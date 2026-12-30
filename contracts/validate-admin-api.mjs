// Validates the Admin API contract (contracts/admin-api/v1): the OpenAPI document and its schemas, the profile against its
// schema and the reference, the contract's own invariants (an Instance Admin reaches no fleet beyond three keys, no route or
// field can carry message content or a credential, every action names its audit entry), the fixtures against the schema of the
// answer they illustrate and against the body a case produces, the case files against their schema, and a replay of every case
// against the reference model of admin-api-reference.mjs. A case that could prove nothing is refused: a request with no
// expectation, a case that ends on an action, a case citing no rule or one that does not exist. After every step of every case
// the reference's invariants are checked (every fleet keeps an enabled owner, the Deployment keeps an enabled Instance Admin,
// no message or secret literal appears in the audit, an event, a preview, a stored answer or an answer). Every rule, every error
// code, every operation, every declared status, every action and every audit action must be asserted by a case. Called from
// validate.mjs.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {
  AdminDeployment, mergeWorld, CONTRACT_VERSION, ACTIONS, NODE_ACTION_KINDS, NODE_KINDS, CREDENTIAL_KINDS, ERRORS, ROUTES, AUDIT_ACTIONS, AUDIT_SCOPES, FLEET_FIELD, ADMIN_FLEET_READ, ADMIN_PRINCIPAL,
  PRINCIPALS, SCOPES, PREVIEW_TTL_S, RETENTION_MAX_DAYS, MARKER_DAYS, DISABLED_ACCOUNT_DAYS, NODE_STALE_AFTER_S, SOURCE_STALE_AFTER_S, ISOLATED_AFTER_S, PAGE_DEFAULT, PAGE_MAX, HEALTH,
  TOKEN_AREAS, EVENTS_DEFAULT, EVENTS_MAX, EVENT_TEXT_MAX, DIAGNOSTICS_DEFAULT, DIAGNOSTICS_MAX, DIAGNOSTICS_DAYS,
} from './admin-api-reference.mjs';

const DIR = 'admin-api/v1';
/** True when `want` is contained in `have`: objects by key, arrays by length and element, scalars exactly. */
export function subset(want, have) {
  if (want === null || typeof want !== 'object') return want === have;
  if (Array.isArray(want)) return Array.isArray(have) && have.length === want.length && want.every((w, i) => subset(w, have[i]));
  return have !== null && typeof have === 'object' && Object.entries(want).every(([k, v]) => subset(v, have[k]));
}
const OK_SCHEMA = {
  getCapabilities: 'Capabilities', listAccounts: 'AccountList', getAccount: 'AccountView', listFleets: 'FleetList', createFleet: 'FleetView', getFleet: 'FleetView', listSources: 'SourceList', createSource: 'SourceView',
  listNodes: 'NodeList', getNode: 'NodeView', runAction: 'ActionResult', previewAction: 'Preview', applyAction: 'ActionResult', readAudit: 'AuditPage', getBackup: 'Backup', getRetention: 'Retention',
  getFederationStatus: 'FederationStatus', getBrokerStatus: 'BrokerStatus', getProxyStatus: 'ProxyStatus', readEvents: 'EventPage', readAccountDiagnostics: 'DiagnosticsPage', readAccountRequests: 'EventPage',
};
const REQUEST_SCHEMA = { createFleet: 'CreateFleetRequest', createSource: 'CreateSourceRequest', runAction: 'ActionRequest', previewAction: 'ActionRequest', applyAction: 'ApplyRequest' };
const WORLD_STEPS = new Set(['tick', 'sweep', 'world', 'peek']);
/** The field names no schema of this contract may carry: content of a message, key material, a credential, a recovery key. */
export const FORBIDDEN_FIELD = /(^|_)(content|text|body|plaintext|ciphertext|payload|secret|password|passphrase|holder|session|cookie)(_|$)|(private|signing|api|recovery|wrapped)_key|key_material|credential_value|message_text/i;
/** The path segments no route of this contract may have: nothing under a fleet or an account but the fields the contract lists, and nothing of recovery. */
export const FORBIDDEN_SEGMENT = /^(messages|message|keys|key|secrets|secret|recovery|restore|devices|members|settings|observations|contacts|identities)$/i;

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
  const d = new AdminDeployment(merged);
  const vars = {};
  const val = (v) => (typeof v === 'string' && v.startsWith('$') ? vars[v.slice(1)]?.id : v);
  const token = (v) => (typeof v === 'string' && v.startsWith('$') ? vars[v.slice(1)]?.token : v);
  const at = (i, s) => `${c.id} step ${i + 1} (${s.do}${s.op ? ` ${s.op}` : ''}${s.change ? ` ${s.change}` : ''})`;
  const literals = () => [...planted, ...merged.messages.map((m) => m.text), ...d.secretValues()];
  c.steps.forEach((st, i) => {
    const where = at(i, st);
    let r;
    let op;
    if (st.do === 'call') {
      op = st.op;
      switch (op) {
        case 'getCapabilities': r = d.getCapabilities(st.actor); break;
        case 'listAccounts': r = d.listAccounts(st.actor); break;
        case 'getAccount': r = d.getAccount(st.actor, st.id); break;
        case 'listFleets': r = d.listFleets(st.actor); break;
        case 'createFleet': r = d.createFleet(st.actor, st.key, st.body); break;
        case 'getFleet': r = d.getFleet(st.actor, st.id); break;
        case 'listSources': r = d.listSources(st.actor); break;
        case 'createSource': r = d.createSource(st.actor, st.key, st.body); break;
        case 'listNodes': r = d.listNodes(st.actor); break;
        case 'getNode': r = d.getNode(st.actor, st.id); break;
        case 'runAction': r = d.runAction(st.actor, st.key, st.body); break;
        case 'previewAction': r = d.previewAction(st.actor, st.body); if (st.as && r.body) vars[st.as] = { id: r.body.preview_id, token: r.body.confirm_token }; break;
        case 'applyAction': r = d.applyAction(st.actor, val(st.preview), { idempotency_key: st.key, confirm_token: token(st.confirm) }); break;
        case 'readAudit': r = d.readAudit(st.actor, st.query ?? {}); break;
        case 'getBackup': r = d.getBackup(st.actor); break;
        case 'getRetention': r = d.getRetention(st.actor); break;
        case 'getFederationStatus': r = d.getFederationStatus(st.actor); break;
        case 'getBrokerStatus': r = d.getBrokerStatus(st.actor); break;
        case 'getProxyStatus': r = d.getProxyStatus(st.actor); break;
        case 'readEvents': r = d.readEvents(st.actor, st.query ?? {}, st.token); break;
        case 'readAccountDiagnostics': r = d.readAccountDiagnostics(st.actor, st.id, st.query ?? {}, st.token); break;
        case 'readAccountRequests': r = d.readAccountRequests(st.actor, st.id, st.query ?? {}, st.token); break;
        default: errors.push(`${where}: unknown operation`); return;
      }
    } else if (st.do === 'route') {
      op = 'route';
      r = d.route(st.method, st.path);
      if (r.body?.routed) errors.push(`${where}: ${st.method} ${st.path} is a route of the contract`);
    } else if (st.do === 'tick') {
      d.now += st.seconds;
    } else if (st.do === 'sweep') {
      const got = d.sweep();
      if (!st.expect) errors.push(`${where}: a sweep that asserts nothing`); else if (!subset(st.expect, got)) errors.push(`${where}: expected ${JSON.stringify(st.expect)}, got ${JSON.stringify(got)}`);
    } else if (st.do === 'world') {
      if (st.change === 'audit') d.auditDown = st.down === true;
      else if (['node', 'source', 'peer', 'user', 'backup', 'retention', 'fleet', 'device', 'log'].includes(st.change)) d.adjust(st.change, st.id, st.set);
      else errors.push(`${where}: unknown world change ${st.change}`);
    } else if (st.do === 'peek') {
      const list = { events: d.events, audit: d.audit, messages: d.messages.map((m) => ({ id: m.id })), devices: Object.entries(d.devices).map(([id, x]) => ({ id, ...x })), observations: d.observations }[st.what];
      if (!list) errors.push(`${where}: unknown peek ${st.what}`);
      else if (!st.expect) errors.push(`${where}: a peek that asserts nothing`);
      else {
        const e = st.expect;
        if (e.count !== undefined && list.length !== e.count) errors.push(`${where}: ${list.length} ${st.what}, expected ${e.count}`);
        (e.items ?? []).forEach((want, k) => { if (!subset(want, list[k])) errors.push(`${where}: ${st.what}[${k}] is ${JSON.stringify(list[k])}, expected ${JSON.stringify(want)}`); });
        for (const [k, want] of Object.entries(e.last ?? {})) { const got = list[list.length - 1]?.[k]; if (got !== want) errors.push(`${where}: the last of ${st.what} has ${k} ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`); }
        seen.peeks.add(st.what);
      }
    } else errors.push(`${where}: unknown step`);
    if (!WORLD_STEPS.has(st.do)) {
      const e = st.expect;
      if (!e) { errors.push(`${where}: a request with no expectation`); return; }
      if (op !== 'route' && !ctx.ops[op]) { errors.push(`${where}: operation ${op} is not in the document`); return; }
      if (op !== 'route') {
        seen.ops.add(op);
        if (!ctx.ops[op].statuses.includes(r.status)) errors.push(`${where}: status ${r.status} is not declared for ${op}`);
        else seen.statuses.add(`${op}:${r.status}`);
      }
      if (r.status !== e.status) errors.push(`${where}: status ${r.status}, expected ${e.status}`);
      if (r.error) {
        if (!check.Error(r.error)) errors.push(`${where}: error body: ${JSON.stringify(check.Error.errors)}`);
        if (e.code !== r.error.code) errors.push(`${where}: error ${r.error.code}, expected ${e.code}`);
        else seen.codes.add(e.code);
        if (e.retryable !== undefined && e.retryable !== r.error.retryable) errors.push(`${where}: retryable ${r.error.retryable}`);
      } else if (op !== 'route') {
        if (e.code) errors.push(`${where}: expected error ${e.code}, got ${r.status}`);
        const schema = check[OK_SCHEMA[op]];
        if (!schema(r.body)) errors.push(`${where}: answer does not match ${OK_SCHEMA[op]}: ${JSON.stringify(schema.errors)}`);
        if (e.body && !subset(e.body, r.body)) errors.push(`${where}: expected ${JSON.stringify(e.body)}, got ${JSON.stringify(r.body)}`);
        if (e.ids) {
          const list = r.body.accounts ?? r.body.fleets ?? r.body.sources ?? r.body.nodes ?? r.body.entries ?? r.body.peers ?? r.body.brokers ?? r.body.proxies;
          const got = list.map((x) => x.id ?? x.instance_id);
          if (JSON.stringify(got) !== JSON.stringify(e.ids)) errors.push(`${where}: ids ${JSON.stringify(got)}, expected ${JSON.stringify(e.ids)}`);
        }
        for (const [id, want] of Object.entries(e.items ?? {})) {
          const list = r.body.accounts ?? r.body.fleets ?? r.body.sources ?? r.body.nodes ?? r.body.entries ?? r.body.peers ?? r.body.brokers ?? r.body.proxies;
          const got = list.find((x) => (x.id ?? x.instance_id) === id);
          if (!got || !subset(want, got)) errors.push(`${where}: item ${id} is ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
        }
        for (const k of e.absent ?? []) if (k in r.body) errors.push(`${where}: the answer has ${k}`);
        if (e.count !== undefined) { const list = r.body.entries ?? r.body.actions ?? r.body.records ?? r.body.events; if (list.length !== e.count) errors.push(`${where}: ${list.length} items, expected ${e.count}`); }
        if (e.exact_keys) for (const x of r.body.fleets ?? [r.body]) if (JSON.stringify(Object.keys(x).sort()) !== JSON.stringify([...e.exact_keys].sort())) errors.push(`${where}: a fleet has the fields ${JSON.stringify(Object.keys(x))}, expected ${JSON.stringify(e.exact_keys)}`);
        if (op === 'previewAction') seen.actions.add(`preview:${r.body.action}`);
        if (op === 'applyAction') seen.actions.add(`apply:${r.body.action}`);
        if (op === 'runAction') seen.actions.add(`run:${r.body.action}`);
        if (op === 'getNode' || op === 'listNodes') for (const n of r.body.nodes ?? [r.body]) seen.health.add(n.health);
        if (op === 'listSources') for (const s of r.body.sources) seen.health.add(`source:${s.health}`);
      }
      if (e.fixture) ctx.fixtures[e.fixture] = r.error ?? r.body;
      if (literals().some((s) => JSON.stringify(r).includes(s))) errors.push(`${where}: a message or a secret literal is in the answer`);
      // The request body is checked against the schema of the operation.
      const bodyOf = { createFleet: st.body, createSource: st.body, runAction: st.body, previewAction: st.body, applyAction: st.confirm === undefined ? {} : { confirm_token: st.confirm.startsWith('$') ? 'ct_00000000000000000000000000000000' : st.confirm } }[op];
      if (bodyOf !== undefined && REQUEST_SCHEMA[op]) {
        const valid = check[REQUEST_SCHEMA[op]](bodyOf);
        if (st.schema_invalid && valid) errors.push(`${where}: marked schema_invalid, and the schema accepts it`);
        else if (!st.schema_invalid && !valid) errors.push(`${where}: request body does not match ${REQUEST_SCHEMA[op]}: ${JSON.stringify(check[REQUEST_SCHEMA[op]].errors)}`);
      } else if (st.schema_invalid) errors.push(`${where}: schema_invalid on a step with no request body`);
    }
    for (const m of d.invariants(literals())) errors.push(`${where}: ${m}`);
  });
  const last = c.steps[c.steps.length - 1];
  if (!last.expect) errors.push(`${c.id}: the case does not end on an assertion`);
  for (const ev of d.events) {
    if (!check.FederationEvent(ev)) errors.push(`${c.id}: an event does not match the event schema of the federation contract: ${JSON.stringify(ev)}`);
    else if (ev.op === 'put' && check.FederationEntity[ev.kind] && !check.FederationEntity[ev.kind](ev.data)) errors.push(`${c.id}: an event does not match the ${ev.kind} entity of the federation contract: ${JSON.stringify(ev)}`);
    else if (!check.FederationEntity[ev.kind]) errors.push(`${c.id}: an event of kind ${ev.kind} has no entity schema`);
    else seen.eventKinds.add(`${ev.kind}:${ev.op}`);
  }
  for (const a of d.audit) {
    if (!check.AuditEntry(a)) errors.push(`${c.id}: an audit entry does not match AuditEntry in the document: ${JSON.stringify(a)}`);
    if (!check.AuditStandalone(a)) errors.push(`${c.id}: an audit entry does not match schemas/audit-entry.schema.json: ${JSON.stringify(a)}`);
    seen.audit.add(a.action);
  }
  return errors;
}

/** Rules about the contract that keep a power from widening, checked on the data and not through the cases. */
export function contractProblems(model = { ACTIONS, NODE_ACTION_KINDS, FLEET_FIELD, ROUTES, ADMIN_FLEET_READ, AUDIT_ACTIONS }) {
  const bad = [];
  const kinds = new Set(NODE_KINDS);
  for (const [name, a] of Object.entries(model.ACTIONS)) {
    if (!/^(account|source|node|backup)\.[a-z_]+$/.test(name)) bad.push(`${name}: not an action name`);
    if (!['account', 'source', 'node', 'deployment'].includes(a.target)) bad.push(`${name}: acts on ${a.target}; the Admin API acts on accounts, sources, nodes and the backup, and on no fleet`);
    if (!name.startsWith(a.target === 'deployment' ? 'backup' : a.target)) bad.push(`${name}: its name and its target differ`);
    if (!model.AUDIT_ACTIONS.includes(a.audit)) bad.push(`${name}: its audit entry ${a.audit} is not an audit action`);
    if (typeof a.destructive !== 'boolean') bad.push(`${name}: destructive is not stated`);
    if (a.target === 'node' && !model.NODE_ACTION_KINDS[name]) bad.push(`${name}: no node kind is named for it`);
  }
  if (new Set(Object.values(model.ACTIONS).map((a) => a.audit)).size !== Object.keys(model.ACTIONS).length) bad.push('two actions write the same audit entry');
  for (const name of ['account.disable', 'account.grant_admin', 'account.revoke_admin', 'source.retire', 'node.restart', 'node.rotate_credential', 'node.remove']) if (model.ACTIONS[name]?.destructive !== true) bad.push(`${name}: a destructive action is previewed and confirmed`);
  for (const name of ['account.enable', 'source.pause', 'source.resume', 'node.drain', 'node.resume', 'backup.run']) if (model.ACTIONS[name]?.destructive !== false) bad.push(`${name}: this action is reversible or harmless and is not previewed`);
  for (const [name, list] of Object.entries(model.NODE_ACTION_KINDS)) {
    if (!model.ACTIONS[name]) bad.push(`${name}: kinds are named for an action that does not exist`);
    for (const k of list) if (!kinds.has(k)) bad.push(`${name}: ${k} is not a kind of node`);
  }
  if (model.NODE_ACTION_KINDS['node.remove']?.includes('backend')) bad.push('node.remove: a Backend instance is retired by the federation contract, not removed here');
  for (const k of model.NODE_ACTION_KINDS['node.rotate_credential'] ?? []) if (!CREDENTIAL_KINDS.includes(k)) bad.push(`node.rotate_credential: ${k} holds no transport credential`);
  // An Instance Admin who is not a Fleet Owner reads exactly the name, the owners and the sharing state of a fleet, and the Admin API shows no more.
  if (JSON.stringify([...model.ADMIN_FLEET_READ].sort()) !== JSON.stringify(['fleet.name', 'fleet.owners', 'sharing.observations'])) bad.push('an Instance Admin reads exactly the name, the owners and the sharing state of a fleet');
  if (JSON.stringify(Object.keys(model.FLEET_FIELD).sort()) !== JSON.stringify([...model.ADMIN_FLEET_READ].sort())) bad.push('the fields of a fleet answer are not the keys an Instance Admin reads');
  const seenRoute = new Set();
  for (const [method, path] of model.ROUTES) {
    if (seenRoute.has(`${method} ${path}`)) bad.push(`${method} ${path} is listed twice`);
    seenRoute.add(`${method} ${path}`);
    if (!['GET', 'POST'].includes(method)) bad.push(`${method} ${path}: the Admin API has no ${method} route; it neither replaces nor deletes`);
    for (const s of path.split('/').filter((x) => x && !x.startsWith('{'))) if (FORBIDDEN_SEGMENT.test(s)) bad.push(`${method} ${path}: the segment ${s} names what no route of the Admin API reaches`);
    if (/^\/(fleets|accounts|nodes|sources)\/\{[a-z_]+\}\//.test(path)) bad.push(`${method} ${path}: nothing is nested under an account, a fleet, a node or a source`);
  }
  return bad;
}

/** Every property name of every schema of the document. */
export function propertyNames(node, out = new Set()) {
  if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (k === 'properties' && v && typeof v === 'object' && !Array.isArray(v)) for (const name of Object.keys(v)) out.add(name);
      propertyNames(v, out);
    }
  }
  return out;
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
  check.AuditStandalone = ajv.compile(readJson('schemas/audit-entry.schema.json'));
  // The federation contract's own schemas, beside this one: every event the reference makes must fit them.
  const federationDir = join(dirname(fileURLToPath(import.meta.url)), 'federation/v1/schemas');
  check.FederationEntity = {};
  check.FederationEvent = () => true;
  if (existsSync(join(federationDir, 'entities.schema.json'))) {
    const fed = JSON.parse(readFileSync(join(federationDir, 'entities.schema.json'), 'utf8'));
    for (const kind of ['user', 'membership', 'assignment', 'setting', 'revocation', 'lift']) check.FederationEntity[kind] = ajv.compile({ $schema: fed.$schema, $defs: fed.$defs, $ref: `#/$defs/${kind}` });
    check.FederationEvent = ajv.compile(JSON.parse(readFileSync(join(federationDir, 'event.schema.json'), 'utf8')));
  }
  const ops = {};
  for (const [path, item] of Object.entries(doc.paths)) for (const [method, o] of Object.entries(item)) ops[o.operationId] = { statuses: Object.keys(o.responses).map(Number), op: o, method: method.toUpperCase(), path };
  const worldFile = readJson('cases/world.json');
  const caseFiles = readdirSync(join(dir, 'cases')).filter((f) => f.endsWith('.json') && !['cases.schema.json', 'world.json'].includes(f)).sort();
  const files = Object.fromEntries(caseFiles.map((f) => [f, readJson(`cases/${f}`)]));
  const planted = Object.values(worldFile.world.secrets ?? {});
  const seen = { ops: new Set(), statuses: new Set(), codes: new Set(), peeks: new Set(), actions: new Set(), audit: new Set(), health: new Set(), eventKinds: new Set() };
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

export function validateAdminApi(dir = DIR, { write = false } = {}) {
  let checked = 0;
  let failures = 0;
  const fail = (m) => { failures++; console.error('FAIL', `admin-api/v1: ${m}`); };
  const ok = (m) => { checked++; console.log('ok  ', `admin-api/v1/${m}`); };
  const context = buildContext(dir);
  const { ajv, doc, fixRef, check, ops, readJson, files, caseFiles, planted, seen, fixtures } = context;
  const contract = `mecon-admin-api/${doc.info.version}`;
  if (doc.info.version !== CONTRACT_VERSION) fail(`openapi.yaml version ${doc.info.version} is not the reference's ${CONTRACT_VERSION}`);

  // the document against the reference
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const enumOf = (name, prop) => (prop ? doc.components.schemas[name].properties[prop].enum : doc.components.schemas[name].enum);
  if (!same(enumOf('Error', 'code'), Object.keys(ERRORS))) fail('openapi.yaml Error codes differ from the reference');
  if (!same(enumOf('AuditEntry', 'action'), AUDIT_ACTIONS)) fail('openapi.yaml audit actions differ from the reference');
  if (!same(enumOf('AuditEntry', 'scope'), AUDIT_SCOPES)) fail('openapi.yaml audit scopes differ from the reference');
  if (!same(enumOf('ActionName'), Object.keys(ACTIONS))) fail('openapi.yaml actions differ from the reference');
  if (!same(enumOf('NodeView', 'kind'), NODE_KINDS)) fail('openapi.yaml node kinds differ from the reference');
  if (!same(enumOf('NodeView', 'health'), HEALTH.filter((h) => h !== 'inactive'))) fail('openapi.yaml node health differs from the reference');
  if (!same(enumOf('SourceView', 'health'), ['ok', 'stale', 'unknown', 'inactive'])) fail('openapi.yaml source health differs from the reference');
  if (!same(doc.components.schemas.Capabilities.properties.actions.items.properties.target.enum, ['account', 'source', 'node', 'deployment'])) fail('openapi.yaml action targets differ from the reference');
  if (doc.components.schemas.RetentionDays.properties.effective.maximum !== RETENTION_MAX_DAYS) fail('openapi.yaml effective retention maximum differs from the reference');
  if (doc.paths['/audit'].get.parameters.find((p) => p.name === 'limit').schema.maximum !== PAGE_MAX) fail('openapi.yaml audit page maximum differs from the reference');
  const eventParameter = (name) => doc.paths['/events'].get.parameters.find((p) => p.name === name).schema;
  if (eventParameter('limit').maximum !== EVENTS_MAX || eventParameter('limit').default !== EVENTS_DEFAULT) fail('openapi.yaml event limits differ from the reference');
  if (eventParameter('device').maxLength !== EVENT_TEXT_MAX || eventParameter('request_id').maxLength !== EVENT_TEXT_MAX) fail('openapi.yaml event filters differ from the reference');
  const documentRoutes = Object.values(ops).map((o) => `${o.method} ${o.path}`).sort();
  if (!same(documentRoutes, ROUTES.map(([m, p]) => `${m} ${p}`).sort())) fail(`openapi.yaml routes differ from the reference's: ${documentRoutes.join(', ')}`);
  for (const [name, o] of Object.entries(ops)) {
    if (!o.statuses.includes(401) || !o.statuses.includes(403)) fail(`${name}: 401 and 403 are not both declared`);
    if (!same(o.op.security, name in TOKEN_AREAS ? [{ sessionCookie: [] }, { agentToken: [] }] : [{ sessionCookie: [] }])) fail(`${name}: not secured by the session cookie${name in TOKEN_AREAS ? ' or an agent token' : ' alone'}`);
    if (o.method === 'POST' && o.path !== '/actions/previews' && !JSON.stringify(o.op.parameters).includes('IdempotencyKey')) fail(`${name}: a write that is not previewed has no Idempotency-Key`);
    if (o.method === 'POST' && !JSON.stringify(o.op.parameters).includes('Csrf')) fail(`${name}: a write has no CSRF token`);
    if (o.method === 'POST' && o.path !== '/actions/previews' && !o.statuses.includes(503)) fail(`${name}: a write that does not declare 503 is not fail-closed on the audit`);
  }
  for (const name of propertyNames(doc.components)) if (FORBIDDEN_FIELD.test(name)) fail(`openapi.yaml has a property named ${name}: no schema of the Admin API carries message content, key material or a credential`);
  ok(`openapi.yaml (${Object.keys(ops).length} operations; error codes, actions, audit actions and routes equal the reference's; no field can carry content or a credential)`);

  // the profile
  const profile = readJson('profile.json');
  const profileSchema = ajv.compile(readJson('profile.schema.json'));
  if (!profileSchema(profile)) { fail(`profile.json does not match profile.schema.json: ${JSON.stringify(profileSchema.errors).slice(0, 600)}`); return { checked, failures, cases: 0 }; }
  if (profile.version !== CONTRACT_VERSION) fail(`profile.json version ${profile.version} is not the reference's ${CONTRACT_VERSION}`);
  if (profile.principal !== ADMIN_PRINCIPAL) fail('profile.json principal differs from the reference');
  if (!same(profile.settings_principals, PRINCIPALS) || !same(profile.settings_scopes, SCOPES)) fail('profile.json principals or scopes differ from the settings contract');
  if (!same(profile.admin_fleet_read, ADMIN_FLEET_READ) || !same(profile.fleet_fields, FLEET_FIELD)) fail('profile.json fleet read differs from the reference');
  if (!same(profile.actions, ACTIONS) || !same(profile.node_action_kinds, NODE_ACTION_KINDS)) fail('profile.json actions differ from the reference');
  if (!same(profile.audit_actions, AUDIT_ACTIONS) || !same(profile.audit_scopes, AUDIT_SCOPES)) fail('profile.json audit actions differ from the reference');
  if (!same(profile.agent_token_areas, TOKEN_AREAS)) fail('profile.json agent token areas differ from the reference');
  if (!same(profile.errors, ERRORS) || !same(profile.routes, ROUTES)) fail('profile.json errors or routes differ from the reference');
  const parameters = { preview_ttl_s: PREVIEW_TTL_S, retention_max_days: RETENTION_MAX_DAYS, marker_days: MARKER_DAYS, disabled_account_days: DISABLED_ACCOUNT_DAYS, node_stale_after_s: NODE_STALE_AFTER_S, source_stale_after_s: SOURCE_STALE_AFTER_S, isolated_after_s: ISOLATED_AFTER_S, page_default: PAGE_DEFAULT, page_max: PAGE_MAX, events_default: EVENTS_DEFAULT, events_max: EVENTS_MAX, event_text_max: EVENT_TEXT_MAX, diagnostics_default: DIAGNOSTICS_DEFAULT, diagnostics_max: DIAGNOSTICS_MAX, diagnostics_days: DIAGNOSTICS_DAYS };
  if (!same(profile.parameters, parameters)) fail('profile.json parameters differ from the reference');
  for (const m of contractProblems({ ACTIONS: profile.actions, NODE_ACTION_KINDS: profile.node_action_kinds, FLEET_FIELD: profile.fleet_fields, ROUTES: profile.routes, ADMIN_FLEET_READ: profile.admin_fleet_read, AUDIT_ACTIONS: profile.audit_actions })) fail(`contract: profile.json: ${m}`);
  for (const m of contractProblems()) fail(`contract: reference: ${m}`);
  for (const [k, v] of Object.entries(profile.builds_on)) if (!existsSync(v)) fail(`builds_on.${k}: ${v} is not a contract directory`);
  if (!profile.builds_on.settings_scopes) fail('profile.json does not build on the settings contract');
  const ruleIds = new Set();
  for (const r of profile.rules) { if (ruleIds.has(r.id)) fail(`rule id repeats: ${r.id}`); ruleIds.add(r.id); }
  for (const dc of profile.decisions) for (const r of dc.rules) if (!ruleIds.has(r)) fail(`decision ${dc.id} cites a rule that does not exist: ${r}`);
  ok('profile.json (equal to the reference; the contract widens no power)');

  // the standalone schema and its examples
  const ex = readJson('fixtures/examples.json');
  if (!check.AuditStandalone(ex.audit_entry) || !check.AuditEntry(ex.audit_entry)) fail('the golden audit entry does not match both schemas');
  for (const [name, bad] of Object.entries(ex.invalid)) {
    if (check.AuditStandalone(bad)) fail(`schemas/audit-entry.schema.json must refuse ${name}`);
    if (check.AuditEntry(bad)) fail(`the document's AuditEntry must refuse ${name}`);
  }
  ok(`schemas/audit-entry.schema.json and fixtures/examples.json (${Object.keys(ex.invalid).length} documents refused)`);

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
  for (const o of profile.open_choices) if (!readme.includes(o.question) || !readme.includes(o.recommendation)) fail(`README.md does not state the open choice ${o.id}`);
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
  for (const [name, a] of Object.entries(ACTIONS)) {
    if (a.destructive) { if (!seen.actions.has(`preview:${name}`) || !seen.actions.has(`apply:${name}`)) fail(`no case previews and applies ${name}`); } else if (!seen.actions.has(`run:${name}`)) fail(`no case runs ${name}`);
  }
  for (const a of AUDIT_ACTIONS) if (!seen.audit.has(a)) fail(`no case writes the audit entry ${a}`);
  for (const h of ['ok', 'stale', 'down', 'unknown']) if (!seen.health.has(h)) fail(`no case shows a node as ${h}`);
  for (const h of ['ok', 'stale', 'unknown', 'inactive']) if (!seen.health.has(`source:${h}`)) fail(`no case shows a source as ${h}`);
  for (const k of ['user:put', 'user:tombstone', 'membership:put', 'setting:put', 'revocation:put', 'lift:put', 'assignment:put']) if (!seen.eventKinds.has(k)) fail(`no case makes a federation event ${k}`);
  for (const w of ['events', 'audit', 'messages', 'devices', 'observations']) if (!seen.peeks.has(w)) fail(`no case reads the ${w}`);
  if (new Set(planted).size < 3) fail('fewer than three different secret literals are planted');
  if (new Set(context.baseWorld.messages.map((m) => m.text)).size < 3) fail('fewer than three different private messages are planted');
  ok(`every rule is cited; every error code, operation, declared status, action and audit action is asserted (${caseCount} cases)`);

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
  return { checked, failures, cases: caseCount, fixtures };
}

if (process.argv[1]?.endsWith('validate-admin-api.mjs')) {
  const r = validateAdminApi();
  console.log(`${r.checked} checks, ${r.failures} failures`);
  process.exit(r.failures ? 1 : 0);
}
