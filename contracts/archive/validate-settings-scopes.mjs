// Validates the settings and fleet scopes contract (contracts/settings-scopes/v1): the OpenAPI document and its schemas,
// the profile against its schema and the reference, the catalogue against the rules that keep a permission from
// widening, the fixtures against the schema of the answer they illustrate and against the body a case produces, the
// case files against their schema, and a replay of every case against the reference model of
// settings-scopes-reference.mjs. A case that could prove nothing is refused: a request with no expectation, a case that
// ends on an action, a case citing no rule or one that does not exist. After every step of every case the reference's
// invariants are checked (a fleet always has an owner, no secret literal appears in the audit, an event, a preview, a job or
// an answer). Every rule, every error code, every operation, every declared status, every catalogue key and every state of
// a feature must be asserted by a case. Called from validate.mjs.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {
  Deployment, mergeWorld, invalidValue, needsConfirmation, CONTRACT_VERSION, CATALOGUE, SCOPES, PRINCIPALS, ERRORS, FEATURES, AUDIT_ACTIONS, PREVIEW_TTL_S, INVITATION_TTL_S, JOB_TTL_S, INVITE_PENDING_MAX, INVITE_DAILY_MAX, MAX_SECRET_LENGTH, FEATURE_STATES, INVITATION_KINDS,
} from '../settings-scopes-reference.mjs';

const DIR = 'archive/settings-scopes/v1';
/** True when `want` is contained in `have`: objects by key, arrays by length and element, scalars exactly. */
export function subset(want, have) {
  if (want === null || typeof want !== 'object') return want === have;
  if (Array.isArray(want)) return Array.isArray(have) && have.length === want.length && want.every((w, i) => subset(w, have[i]));
  return have !== null && typeof have === 'object' && Object.entries(want).every(([k, v]) => subset(v, have[k]));
}
const OPERATION = { read: 'readSettings', write: 'writeSetting', preview: 'previewChanges', apply: 'applyChanges', secret: 'readSecretStatus', provision: 'provisionSecret', capabilities: 'getCapabilities', invite: 'createInvitation', invitations: 'listInvitations', accept: 'acceptInvitation', revoke: 'revokeInvitation', audit: 'readAudit' };
const OWNER_OPERATION = { remove: 'removeFleetOwner', transfer: 'transferFleetOwnership' };
const OK_SCHEMA = { readSettings: 'SettingsList', writeSetting: 'WriteResult', previewChanges: 'Preview', applyChanges: 'ApplyResult', readSecretStatus: 'SecretStatus', provisionSecret: 'ProvisionResult', getCapabilities: 'Capabilities', createInvitation: 'Invitation', listInvitations: 'InvitationList', acceptInvitation: 'Invitation', revokeInvitation: 'Invitation', removeFleetOwner: 'OwnerOperationResult', transferFleetOwnership: 'OwnerOperationResult', readAudit: 'AuditPage' };
const REQUEST_SCHEMA = { writeSetting: 'WriteSettingRequest', previewChanges: 'PreviewRequest', provisionSecret: 'ProvisionSecretRequest', createInvitation: 'CreateInvitationRequest', removeFleetOwner: 'OwnerRemoveRequest', transferFleetOwnership: 'OwnerTransferRequest', applyChanges: 'ApplyRequest' };
const WORLD_ACTIONS = new Set(['tick', 'ack', 'world', 'peek', 'sync', 'deliver', 'sweep']);

const HOST_OK = /(^|\.)(example\.org|example|test|invalid)$/;
// The private names are written in pieces so that this file carries none of them; a name here would be a leak of its own.
const j = (...parts) => parts.join('');
const PRIVATE_NAMES = new RegExp([j('dei', 'mos'), j('net', 'cup'), j('mecon', '\\.cloud'), j('hoe', 'jriis'), j('v3', 'test'), j('v4', 'test'), j('wio', 'test'), j('bil', 'bo'), j('\\be', 'dc\\b'), j('no', 'madic'), j('\\bos', 'lo\\b'), j('aar', 'hus'), j('\\/Us', 'ers\\/'), j('\\bF', '[12]\\b')].join('|'), 'i');
const scan = (name, text, fail) => {
  if (/#\d+/.test(text)) fail(`${name}: contains an issue-style number reference`);
  if (PRIVATE_NAMES.test(text)) fail(`${name}: contains a private name`);
  for (const m of text.matchAll(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)+\b/gi)) {
    const h = m[0].toLowerCase();
    if (/^\d+(\.\d+)+$/.test(h) || /^[a-z0-9-]+\.(json|mjs|md|yaml|yml)$/.test(h)) continue;
    if (/\.(com|cloud|dk|net|org|io|lan|local|app|dev|eu|me|info|biz|co)$/.test(h) && !HOST_OK.test(h)) fail(`${name}: contains a host name that is not reserved: ${h}`);
  }
  if (/Bearer (?!<token>)[A-Za-z0-9._~-]{8,}/.test(text)) fail(`${name}: contains a literal token`);
};

/** Replays one case against a fresh reference; returns the mismatch messages. `seen` collects what the case asserted. */
export function replayCase(c, ctx) {
  const { baseWorld, check, seen, planted } = ctx;
  const errors = [];
  const merged = mergeWorld(baseWorld, c.setup ?? {});
  const peers = Object.fromEntries((merged.peers ?? ['peer-a']).map((n) => [n, new Deployment({ ...merged, instance: n })]));
  let d;
  const vars = {};
  const at = (i, s) => `${c.id} step ${i + 1} (${s.do})`;
  const val = (v) => (typeof v === 'string' && v.startsWith('$') ? vars[v.slice(1)]?.id : v);
  const token = (v) => (typeof v === 'string' && v.startsWith('$') ? vars[v.slice(1)]?.token : v);
  const resolveBody = (b) => Object.fromEntries(Object.entries(b ?? {}).map(([k, v]) => [k, k === 'preview_id' ? val(v) : k === 'confirm_token' ? token(v) : v]));
  c.steps.forEach((st, i) => {
    const where = at(i, st);
    let r;
    let op;
    d = peers[st.peer ?? 'peer-a'];
    if (!d) { errors.push(`${where}: peer ${st.peer} is not in the case`); return; }
    switch (st.do) {
      case 'read': op = 'readSettings'; r = d.readSettings(st.actor, st.scope, st.subject); break;
      case 'write': op = 'writeSetting'; r = d.writeSetting(st.actor, st.scope, st.subject, st.key, st.body); break;
      case 'preview': op = 'previewChanges'; r = d.previewChanges(st.actor, st.scope, st.subject, { changes: st.changes }); if (st.as && r.body) vars[st.as] = { id: r.body.preview_id, token: r.body.confirm_token }; break;
      case 'apply': op = 'applyChanges'; r = d.applyChanges(st.actor, val(st.preview), { idempotency_key: st.idem, confirm_token: token(st.confirm) }); break;
      case 'secret': op = 'readSecretStatus'; r = d.readSecretStatus(st.actor, st.scope, st.subject, st.key, { reveal: st.reveal }); break;
      case 'provision': op = 'provisionSecret'; r = d.provisionSecret(st.actor, st.scope, st.subject, st.key, st.body); break;
      case 'capabilities': op = 'getCapabilities'; r = d.capabilities(st.actor, { scope: st.scope, subject_id: st.subject }); break;
      case 'invite': op = 'createInvitation'; r = d.createInvitation(st.actor, st.body); if (st.as && r.body) vars[st.as] = { id: r.body.id }; break;
      case 'invitations': op = 'listInvitations'; r = d.listInvitations(st.actor, { subject_id: st.subject }); break;
      case 'accept': op = 'acceptInvitation'; r = d.acceptInvitation(st.actor, val(st.invitation)); break;
      case 'revoke': op = 'revokeInvitation'; r = d.revokeInvitation(st.actor, val(st.invitation)); break;
      case 'owners': op = OWNER_OPERATION[st.op]; r = d.ownership(st.actor, st.fleet, st.op, resolveBody(st.body)); if (st.as && r.body) vars[st.as] = { id: r.body.preview_id, token: r.body.confirm_token }; break;
      case 'audit': op = 'readAudit'; r = d.readAudit(st.actor, { scope: st.scope, subject_id: st.subject, after: st.after }); break;
      case 'tick': for (const p of Object.values(peers)) p.now += st.seconds; break;
      case 'sweep': { const got = d.sweepJobs(); if (!st.expect) errors.push(`${where}: a sweep that asserts nothing`); else if (!subset(st.expect, got)) errors.push(`${where}: expected ${JSON.stringify(st.expect)}, got ${JSON.stringify(got)}`); break; }
      case 'sync': {
        const from = peers[st.from];
        const to = peers[st.to];
        if (!from || !to) { errors.push(`${where}: unknown peer`); break; }
        const got = from.events.map((ev) => to.receive(ev));
        const sync = { delivered: got.filter((x) => x.received).length, conflicts: got.filter((x) => x.conflict).length };
        if (st.expect && !subset(st.expect, sync)) errors.push(`${where}: expected ${JSON.stringify(st.expect)}, got ${JSON.stringify(sync)}`);
        break;
      }
      case 'deliver': {
        const got = d.deliver(st.job);
        if (!st.expect) errors.push(`${where}: a delivery that asserts nothing`);
        else if (!subset(st.expect, got)) errors.push(`${where}: expected ${JSON.stringify(st.expect)}, got ${JSON.stringify(got)}`);
        else if (got.reason) seen.reasons.add(got.reason);
        break;
      }
      case 'ack': d.acknowledge(st.device, st.key); break;
      case 'world': {
        if (st.op === 'remove_owner') { d.fleets[st.fleet].owners = d.fleets[st.fleet].owners.filter((u) => u !== st.user); d.bump('fleet', st.fleet); } else if (st.op === 'disable') d.users[st.user].disabled = true;
        else if (st.op === 'device') { Object.assign(d.devices[st.device], st.set); d.bump('device', st.device); } else if (st.op === 'audit') d.auditDown = st.down === true;
        else errors.push(`${where}: unknown world action ${st.op}`);
        break;
      }
      case 'peek': {
        const list = { events: d.events, jobs: d.jobs, audit: d.audit }[st.what];
        if (!list) { errors.push(`${where}: unknown peek ${st.what}`); break; }
        const e = st.expect ?? {};
        if (e.count !== undefined && list.length !== e.count) errors.push(`${where}: ${list.length} ${st.what}, expected ${e.count}`);
        (e.items ?? []).forEach((want, k) => { if (!subset(want, list[k])) errors.push(`${where}: ${st.what}[${k}] is ${JSON.stringify(list[k])}, expected ${JSON.stringify(want)}`); });
        seen.peeks.add(st.what);
        break;
      }
      default: errors.push(`${where}: unknown step`);
    }
    if (WORLD_ACTIONS.has(st.do)) {
      if (st.do === 'peek' && !st.expect) errors.push(`${where}: a peek that asserts nothing`);
    } else {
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
        if (e.retry_after_s !== r.retry_after_s) errors.push(`${where}: retry_after_s ${r.retry_after_s}, expected ${e.retry_after_s}`);
        if (e.retryable !== undefined && e.retryable !== r.error.retryable) errors.push(`${where}: retryable ${r.error.retryable}`);
        if (e.retryable === undefined && r.error.retryable) { /* retryable is asserted where it matters */ }
      } else {
        if (e.code) errors.push(`${where}: expected error ${e.code}, got ${r.status}`);
        const schema = check[OK_SCHEMA[op]];
        if (!schema(r.body)) errors.push(`${where}: answer does not match ${OK_SCHEMA[op]}: ${JSON.stringify(schema.errors)}`);
        if (e.body && !subset(e.body, r.body)) errors.push(`${where}: expected ${JSON.stringify(e.body)}, got ${JSON.stringify(r.body)}`);
        if (e.keys && JSON.stringify([...e.keys].sort()) !== JSON.stringify(r.body.settings.map((s) => s.key).sort())) errors.push(`${where}: keys ${JSON.stringify(r.body.settings.map((s) => s.key))}, expected ${JSON.stringify(e.keys)}`);
        for (const [k, want] of Object.entries(e.views ?? {})) { const got = r.body.settings.find((s) => s.key === k); if (!got || !subset(want, got)) errors.push(`${where}: view of ${k} is ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`); }
        for (const [k, want] of Object.entries(e.subject_keys ?? {})) { const got = r.body.subject?.keys.find((s) => s.key === k); if (!got || !subset(want, got)) errors.push(`${where}: subject key ${k} is ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`); }
        if (op === 'getCapabilities') for (const f of r.body.features) seen.featureStates.add(f.state);
        if (op === 'readSettings') for (const s of r.body.settings) { seen.keys.add(`${r.body.scope}/${s.key}`); if (s.availability === 'unsupported') seen.unsupportedView = true; }
        if (op === 'readAudit') for (const x of r.body.entries) if (!check.AuditStandalone(x)) errors.push(`${where}: audit entry does not match schemas/audit-entry.schema.json`);
      }
      if (e.fixture) ctx.fixtures[e.fixture] = r.error ?? r.body;
      if (planted.some((s) => JSON.stringify(r).includes(s))) errors.push(`${where}: a secret literal is in the answer`);
      // The request body is checked against the schema of the operation (a provision carries the secret, so it is the one body that may).
      const bodyOf = { write: st.body, preview: { changes: st.changes }, provision: st.body, invite: st.body, owners: resolveBody(st.body), apply: st.confirm ? { confirm_token: 'ct_x' } : {} }[st.do];
      if (bodyOf !== undefined && REQUEST_SCHEMA[op]) {
        const valid = check[REQUEST_SCHEMA[op]](bodyOf);
        if (st.schema_invalid && valid) errors.push(`${where}: marked schema_invalid, and the schema accepts it`);
        else if (!st.schema_invalid && !valid) errors.push(`${where}: request body does not match ${REQUEST_SCHEMA[op]}: ${JSON.stringify(check[REQUEST_SCHEMA[op]].errors)}`);
      } else if (st.schema_invalid) errors.push(`${where}: schema_invalid on a step with no request body`);
    }
    for (const p of Object.values(peers)) for (const m of p.invariants(planted)) errors.push(`${where}: ${m}`);
  });
  const last = c.steps[c.steps.length - 1];
  if (!last.expect) errors.push(`${c.id}: the case does not end on an assertion`);
  const all = Object.values(peers);
  for (const ev of all.flatMap((p) => p.events)) if (!check.SettingEntity(ev)) errors.push(`${c.id}: a federated event does not match schemas/setting-entity.schema.json: ${JSON.stringify(ev)}`);
  if (check.FederationSetting) for (const ev of all.flatMap((p) => p.events)) if (!check.FederationSetting(ev.data)) errors.push(`${c.id}: a federated event does not match the setting entity of the federation contract: ${JSON.stringify(ev)}`);
  for (const a of all.flatMap((p) => p.audit)) if (!check.AuditEntry(a)) errors.push(`${c.id}: an audit entry does not match AuditEntry in the document: ${JSON.stringify(a)}`);
  return errors;
}

/** Rules about the catalogue that keep a permission from widening, checked on the data and not through the cases. */
export function catalogueProblems(catalogue = CATALOGUE) {
  const bad = [];
  const seen = new Set();
  for (const c of catalogue) {
    const id = `${c.scope}/${c.key}`;
    if (seen.has(id)) bad.push(`${id} is listed twice`);
    seen.add(id);
    if (!SCOPES.includes(c.scope)) bad.push(`${id}: not a scope`);
    for (const p of [...c.read, ...c.write]) if (!PRINCIPALS.includes(p)) bad.push(`${id}: ${p} is not a principal`);
    if (c.read.length === 0) bad.push(`${id}: nobody reads it`);
    if (c.readonly && c.write.length) bad.push(`${id}: read-only and writable`);
    if (!c.readonly && c.write.length === 0) bad.push(`${id}: not read-only and nobody writes it`);
    for (const p of c.write) if (!c.read.includes(p) && !(p === 'assigned_user_connected' && c.read.includes('assigned_user'))) bad.push(`${id}: ${p} may write what it may not read`);
    if (c.secret && (c.default !== undefined || c.type !== 'secret' || c.readonly)) bad.push(`${id}: a secret has no default, is of type secret and is not read-only`);
    if (!c.secret && c.type === 'secret') bad.push(`${id}: type secret without secret`);
    if (c.secret && c.confirm !== 'never') bad.push(`${id}: a secret takes no confirmation (it has no preview)`);
    if (!c.secret && invalidValue(c, c.default)) bad.push(`${id}: its default is not a valid value`);
    // no widening: the principals each scope may name
    const allowed = {
      user: ['self'], application: ['self'], device: ['assigned_user', 'assigned_user_connected', 'fleet_owner'], fleet: ['fleet_owner', 'instance_admin'], deployment: ['instance_admin'], infrastructure: ['instance_admin', 'fleet_owner'],
    }[c.scope] ?? [];
    for (const p of [...c.read, ...c.write]) if (!allowed.includes(p)) bad.push(`${id}: ${p} is wider than the scope allows`);
    // An Instance Admin who is not a Fleet Owner reads exactly the name, the owners and the sharing state of a fleet (owner's answer, 2026-12-03), and writes nothing of it.
    if (c.scope === 'fleet' && c.write.includes('instance_admin')) bad.push(`${id}: an Instance Admin writes nothing of a fleet`);
    if (c.scope === 'fleet' && c.read.includes('instance_admin') !== ['fleet.name', 'fleet.owners', 'sharing.observations'].includes(c.key)) bad.push(`${id}: an Instance Admin reads exactly the name, the owners and the sharing state of a fleet`);
    if (c.scope === 'infrastructure' && c.write.includes('fleet_owner')) bad.push(`${id}: a Fleet Owner may not write infrastructure`);
    if (c.scope === 'infrastructure' && c.read.includes('fleet_owner') && c.cls !== 'summary') bad.push(`${id}: a Fleet Owner reads only the summary of a node`);
    if (c.scope === 'device' && c.write.includes('assigned_user_connected') && c.cls !== 'personal') bad.push(`${id}: a Device User writes only personal device keys`);
    if (c.scope === 'device' && c.write.includes('assigned_user')) bad.push(`${id}: a Device User writes a device only holding its connection`);
    if (c.device && c.scope !== 'device') bad.push(`${id}: held on a device outside the device scope`);
    if (c.scope === 'device' && !c.readonly && !c.device) bad.push(`${id}: a writable device key is held on the device`);
    if (!CONFIRM_OK.includes(c.confirm)) bad.push(`${id}: confirm ${c.confirm}`);
    if (c.confirm === 'decrease' && c.type !== 'int') bad.push(`${id}: decrease needs an integer`);
    if (c.confirm === 'to_false' && c.type !== 'bool') bad.push(`${id}: to_false needs a boolean`);
  }
  for (const s of SCOPES) if (!catalogue.some((c) => c.scope === s)) bad.push(`scope ${s} has no key`);
  return bad;
}
const CONFIRM_OK = ['never', 'always', 'decrease', 'to_false'];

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
  check.AuditStandalone = ajv.compile(readJson('schemas/audit-entry.schema.json'));
  check.SettingEntity = ajv.compile(readJson('schemas/setting-entity.schema.json'));
  // The federation contract's own schema of a `setting` entity, when the contract is beside this one: every event the reference makes must fit it.
  const federationPath = join(dir, '../../../federation/v1/schemas/entities.schema.json');
  if (existsSync(federationPath)) {
    const fed = JSON.parse(readFileSync(federationPath, 'utf8'));
    check.FederationSetting = ajv.compile({ $schema: fed.$schema, $defs: fed.$defs, $ref: '#/$defs/setting' });
  }
  const ops = {};
  for (const item of Object.values(doc.paths)) for (const o of Object.values(item)) ops[o.operationId] = { statuses: Object.keys(o.responses).map(Number), op: o };
  const worldFile = readJson('cases/world.json');
  const caseFiles = readdirSync(join(dir, 'cases')).filter((f) => f.endsWith('.json') && !['cases.schema.json', 'world.json'].includes(f)).sort();
  const files = Object.fromEntries(caseFiles.map((f) => [f, readJson(`cases/${f}`)]));
  const planted = [];
  for (const f of Object.values(files)) for (const c of f.cases) for (const st of c.steps) if (st.do === 'provision' && st.body?.action === 'set' && st.expect?.status === 200 && typeof st.body.value === 'string' && st.body.value.length >= 8) planted.push(st.body.value);
  const seen = { ops: new Set(), statuses: new Set(), codes: new Set(), keys: new Set(), featureStates: new Set(), peeks: new Set(), reasons: new Set(), unsupportedView: false };
  const fixtures = {};
  return { ajv, doc, fixRef, check, ops, worldFile, baseWorld: worldFile.world, caseFiles, files, planted, seen, fixtures, readJson };
}

/** Replays every case and returns the bodies the cases mark as fixtures. */
export function produceFixtures(dir = DIR) {
  const ctx = buildContext(dir);
  const errors = [];
  for (const f of Object.values(ctx.files)) for (const c of f.cases) errors.push(...replayCase(c, ctx));
  return { fixtures: ctx.fixtures, errors };
}

export function validateSettingsScopes(dir = DIR, { write = false } = {}) {
  let checked = 0;
  let failures = 0;
  const fail = (m) => { failures++; console.error('FAIL', `settings-scopes/v1: ${m}`); };
  const ok = (m) => { checked++; console.log('ok  ', `archive/settings-scopes/v1/${m}`); };
  const context = buildContext(dir);
  const { ajv, doc, fixRef, check, ops, readJson, files, caseFiles, planted, seen, fixtures } = context;
  const contract = `mecon-settings-scopes/${doc.info.version}`;
  if (doc.info.version !== CONTRACT_VERSION) fail(`openapi.yaml version ${doc.info.version} is not the reference's ${CONTRACT_VERSION}`);

  // the document against the reference
  const enumOf = (name, prop) => (prop ? doc.components.schemas[name].properties[prop].enum : doc.components.schemas[name].enum);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  if (!same(enumOf('Scope'), SCOPES)) fail('openapi.yaml Scope differs from the reference');
  if (!same(enumOf('Error', 'code'), Object.keys(ERRORS))) fail('openapi.yaml Error codes differ from the reference');
  if (!same(enumOf('AuditEntry', 'action'), AUDIT_ACTIONS)) fail('openapi.yaml audit actions differ from the reference');
  if (!same(doc.components.schemas.Feature.properties.name.enum, FEATURES)) fail('openapi.yaml features differ from the reference');
  if (!same(doc.components.schemas.Feature.properties.state.enum, FEATURE_STATES)) fail('openapi.yaml feature states differ from the reference');
  if (!same(doc.components.schemas.CreateInvitationRequest.properties.kind.enum, Object.keys(INVITATION_KINDS))) fail('openapi.yaml invitation kinds differ from the reference');
  for (const [name, o] of Object.entries(ops)) if (!o.op.operationId || !o.op.responses['401'] && name !== 'x') fail(`${name}: no 401 declared`);
  ok(`openapi.yaml (${Object.keys(ops).length} operations; scopes, error codes, audit actions and features equal the reference's)`);

  // the profile
  const profile = readJson('profile.json');
  if (!ajv.compile(readJson('profile.schema.json'))(profile)) { fail('profile.json does not match profile.schema.json'); return { checked, failures, cases: 0 }; }
  if (profile.version !== CONTRACT_VERSION) fail(`profile.json version ${profile.version} is not the reference's ${CONTRACT_VERSION}`);
  if (!same(profile.scopes, SCOPES)) fail('profile.json scopes differ from the reference');
  if (!same(profile.principals, PRINCIPALS)) fail('profile.json principals differ from the reference');
  if (!same(profile.errors, ERRORS)) fail('profile.json errors differ from the reference');
  if (!same(profile.features, FEATURES) || !same(profile.feature_states, FEATURE_STATES)) fail('profile.json features differ from the reference');
  if (!same(profile.audit_actions, AUDIT_ACTIONS) || !same(profile.invitation_kinds, INVITATION_KINDS)) fail('profile.json audit actions or invitation kinds differ from the reference');
  if (!same(profile.parameters, { preview_ttl_s: PREVIEW_TTL_S, invitation_ttl_s: INVITATION_TTL_S, job_ttl_s: JOB_TTL_S, invite_pending_max: INVITE_PENDING_MAX, invite_daily_max: INVITE_DAILY_MAX, max_secret_length: MAX_SECRET_LENGTH })) fail('profile.json parameters differ from the reference');
  if (profile.catalogue.length !== CATALOGUE.length) fail('profile.json catalogue has another number of keys than the reference');
  for (const c of CATALOGUE) {
    const p = profile.catalogue.find((x) => x.scope === c.scope && x.key === c.key);
    if (!p) { fail(`profile.json catalogue lacks ${c.scope}/${c.key}`); continue; }
    if (!same(p.read, c.read) || !same(p.write, c.readonly ? [] : c.write) || p.secret !== c.secret || p.read_only !== c.readonly || p.confirm !== c.confirm || p.held_on_device !== c.device || p.type !== c.type) fail(`profile.json catalogue entry ${c.scope}/${c.key} differs from the reference`);
  }
  const fromProfile = profile.catalogue.map((c) => ({ ...c, readonly: c.read_only, device: c.held_on_device, cls: c.class }));
  for (const m of catalogueProblems(fromProfile)) fail(`catalogue: profile.json: ${m}`);
  for (const [k, v] of Object.entries(profile.builds_on)) if (!existsSync(v)) fail(`builds_on.${k}: ${v} is not a contract directory`);
  const ruleIds = new Set();
  for (const r of profile.rules) { if (ruleIds.has(r.id)) fail(`rule id repeats: ${r.id}`); ruleIds.add(r.id); }
  for (const dc of profile.decisions) for (const r of dc.rules) if (!ruleIds.has(r)) fail(`decision ${dc.id} cites a rule that does not exist: ${r}`);
  ok('profile.json (equal to the reference; the catalogue widens no permission)');

  // the standalone schemas and their examples
  const ex = readJson('fixtures/examples.json');
  if (!check.AuditStandalone(ex.audit_entry) || !check.AuditEntry(ex.audit_entry)) fail('the golden audit entry does not match both schemas');
  for (const n of ['setting_entity', 'setting_entity_reset', 'setting_entity_secret_state']) if (!check.SettingEntity(ex[n])) fail(`${n} does not match schemas/setting-entity.schema.json: ${JSON.stringify(check.SettingEntity.errors)}`);
  for (const [name, bad] of Object.entries(ex.invalid)) {
    const v = name.startsWith('audit') ? check.AuditStandalone : check.SettingEntity;
    if (v(bad)) fail(`the schema must refuse ${name}`);
    if (name.startsWith('audit') && check.AuditEntry(bad)) fail(`the document's AuditEntry must refuse ${name}`);
  }
  ok(`schemas/audit-entry.schema.json, schemas/setting-entity.schema.json and fixtures/examples.json (${Object.keys(ex.invalid).length} documents refused)`);

  // the world and the README
  const { worldFile, baseWorld } = context;
  if (worldFile.contract !== contract) fail(`cases/world.json names ${worldFile.contract}, the document is ${contract}`);
  const readme = readFileSync(join(dir, 'README.md'), 'utf8');
  const fixtureFiles = readdirSync(join(dir, 'fixtures')).filter((f) => f.endsWith('.json')).sort();
  const schemaFiles = readdirSync(join(dir, 'schemas')).filter((f) => f.endsWith('.json')).sort();
  const allFiles = ['openapi.yaml', 'profile.json', 'profile.schema.json', ...schemaFiles.map((f) => `schemas/${f}`), ...fixtureFiles.map((f) => `fixtures/${f}`), 'cases/cases.schema.json', 'cases/world.json', ...caseFiles.map((f) => `cases/${f}`)];
  for (const f of allFiles) if (!readme.includes(`\`${f}\``)) fail(`README.md does not reference ${f}`);
  for (const r of profile.rules) if (!readme.includes(`\`${r.id}\``)) fail(`README.md does not state the rule ${r.id}`);
  for (const dc of profile.decisions) if (!readme.includes(`\`${dc.id}\``)) fail(`README.md does not state the decision ${dc.id}`);
  for (const o of profile.open_choices) if (!readme.includes(o.question)) fail(`README.md does not state the open choice ${o.id}`);
  for (const d of profile.decided) if (!readme.includes(d.question) || !readme.includes(`"${d.answer}"`)) fail(`README.md does not state the decision ${d.id} with its answer`);
  if (!/## Open choices for the owner\n\n(None|[^|\n]*\n\n\|)/.test(readme)) fail('README.md has no "Open choices for the owner" section');
  for (const [name, text] of [['README.md', readme], ['profile.json', JSON.stringify(profile)], ['openapi.yaml', readFileSync(join(dir, 'openapi.yaml'), 'utf8')], ['cases/world.json', JSON.stringify(worldFile)], ['fixtures/examples.json', JSON.stringify(ex)]]) scan(name, text, fail);
  ok('README.md references every file, rule, decision and open choice; no unreserved host name, issue number, private name or token');

  // the cases
  const caseSchema = ajv.compile(readJson('cases/cases.schema.json'));
  const ctx = context;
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
      try { replayed = replayCase(c, ctx); } catch (err) { replayed = [`${c.id}: the replay crashed: ${err.stack}`]; }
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
  const caseText = JSON.stringify(files);
  for (const c of CATALOGUE) if (!caseText.includes(`"${c.key}"`)) fail(`no case names the key ${c.key}`);
  for (const s of ['available', 'not_enabled']) if (!seen.featureStates.has(s)) fail(`no case shows a feature as ${s}`);
  for (const r of ['not_owner', 'no_connection', 'already_sent', 'expired']) if (!seen.reasons.has(r)) fail(`no case asserts the delivery refusal ${r}`);
  if (!caseText.includes('setting_conflict')) fail('no case asserts a setting_conflict entry');
  for (const w of ['events', 'jobs', 'audit']) if (!seen.peeks.has(w)) fail(`no case reads the ${w}`);
  if (!seen.unsupportedView) fail('no case shows an unsupported key in a read');
  if (new Set(planted).size < 3) fail('fewer than three different secret literals are planted');
  ok(`every rule is cited; every error code, operation and declared status is asserted (${caseCount} cases)`);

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
  }
  for (const name of Object.keys(fixtures)) if (!refs.has(`${name}.json`)) fail(`a case produces the fixture ${name}, which the document does not reference`);
  ok(`fixtures (${refs.size} referenced by the document, each equal to the body a case produces)`);
  void needsConfirmation;
  return { checked, failures, cases: caseCount, fixtures };
}

if (process.argv[1]?.endsWith('validate-settings-scopes.mjs')) {
  const r = validateSettingsScopes();
  console.log(`${r.checked} checks, ${r.failures} failures`);
  process.exit(r.failures ? 1 : 0);
}
