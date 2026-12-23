// Validates the identity custody contract (contracts/identity-custody/v1), draft.1 part one: the export, sealed copy, custody and
// audit schemas against golden and refused examples, and three checks the schemas alone do not make:
// - no property name a schema defines, and no key of a golden document, is a secret's name by the federation contract's rule
//   (fd-no-secrets), so a custody event can travel as federated data and an audit entry or a view cannot be read as one
//   (ic-audit-no-material, ic-federate);
// - every refusal code the README's table lists is in the refusal schema, and the reverse;
// - the export refusals keep the order of ic-export-accept: the KEK check right before the seal is opened;
// - every rule id the README cites is defined once in its Rules list, and every defined rule is cited outside that list.
// Part two adds the profile and the cases:
// - the profile fits its schema, names contracts that exist, and agrees with the reference model, the README's refusal tables and
//   the schemas (one source of truth for the version, suite, states, uses, ends and both refusal orders);
// - every case file fits the case schema, and every case is replayed against the reference model (identity-custody-reference.mjs):
//   each step's answer meets its `expect`; every audit entry, of every peer the case has known (a cold recovery replaces the
//   peers), fits the audit schema, checked after each step; every status view fits its schema; no export refused before the seal
//   opened a seal; no carrier can open an export, and the bytes the model's carrier hands on (world.carry) are the bytes it took;
//   after every step no private key material is visible anywhere anyone can read, and no nonce or sealed value outside the
//   federated events. A case stops at its first exception;
// - coverage: every rule the README defines is cited by a case, and the cases reach every refusal, state, end and carrier.
// Called from validate.mjs.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import * as REFERENCE from './identity-custody-reference.mjs';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { isSecretName } from './federation-reference.mjs';

const DIR = new URL('./identity-custody/v1/', import.meta.url).pathname;
const SCHEMAS = { export: 'export.schema.json', sealed_copy: 'sealed-copy.schema.json', custody: 'custody.schema.json', audit: 'audit.schema.json' };
const GOLDEN_SCHEMA = (name) => (name.startsWith('audit_') ? 'audit' : name.startsWith('custody_') ? 'custody' : name);
const read = (p) => JSON.parse(readFileSync(p, 'utf8'));

/** Every property name defined anywhere in a schema document. */
export function propertyNames(schema) {
  const out = [];
  const walk = (v) => {
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (!v || typeof v !== 'object') return;
    if (v.properties && typeof v.properties === 'object') out.push(...Object.keys(v.properties));
    for (const c of Object.values(v)) walk(c);
  };
  walk(schema);
  return out;
}

/** Every key of a document, at any depth. */
export function keysOf(doc) {
  const out = [];
  const walk = (v) => {
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (!v || typeof v !== 'object') return;
    for (const [k, c] of Object.entries(v)) { out.push(k); walk(c); }
  };
  walk(doc);
  return out;
}

/** The refusal codes of the README's export table and its use sentence, and the rule ids it defines and cites. */
export function readmeFacts(text) {
  const rulesAt = text.indexOf('\n## Rules\n');
  const rulesEnd = text.indexOf('\n## ', rulesAt + 1);
  const rulesBlock = text.slice(rulesAt, rulesEnd);
  const defined = [...rulesBlock.matchAll(/^- `(ic-[a-z0-9-]+)`:/gm)].map((m) => m[1]);
  const outside = text.slice(0, rulesAt) + text.slice(rulesEnd);
  const cited = new Set([...outside.matchAll(/`(ic-[a-z0-9-]+)`/g)].map((m) => m[1]));
  const refAt = text.indexOf('\n## Refusals\n');
  const refBlock = text.slice(refAt, text.indexOf('\n## ', refAt + 1));
  const exportTable = refBlock.slice(0, refBlock.indexOf('A use of a copy'));
  const exportOrder = [...exportTable.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]);
  const codes = new Set([...refBlock.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]));
  for (const m of refBlock.matchAll(/with `([a-z_]+)`/g)) codes.add(m[1]);
  return { defined, cited, codes, exportOrder };
}

const caseFiles = (dir) => readdirSync(join(dir, 'cases')).filter((f) => f.endsWith('.json') && f !== 'cases.schema.json').sort().map((f) => ({ file: f, doc: read(join(dir, 'cases', f)) }));

export function validateIdentityCustody({ dir = DIR, readme = readFileSync(join(dir, 'README.md'), 'utf8'), examples = read(join(dir, 'fixtures/examples.json')), patchSchemas = null,
  profile = read(join(dir, 'profile.json')), cases = caseFiles(dir), model = REFERENCE } = {}) {
  let checked = 0;
  const errors = [];
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  const docs = Object.fromEntries(Object.entries(SCHEMAS).map(([k, f]) => [k, read(join(dir, 'schemas', f))]));
  if (patchSchemas) patchSchemas(docs);
  for (const s of Object.values(docs)) ajv.addSchema(s);
  const check = Object.fromEntries(Object.entries(docs).map(([k, s]) => [k, ajv.getSchema(s.$id)]));

  for (const [k, s] of Object.entries(docs)) {
    for (const name of propertyNames(s)) if (isSecretName(name)) errors.push(`identity-custody schema ${k}: the property ${name} is a secret's name by fd-no-secrets`);
  }
  for (const [name, doc] of Object.entries(examples.golden ?? {})) {
    checked += 1;
    const v = check[GOLDEN_SCHEMA(name)];
    if (!v) { errors.push(`identity-custody golden ${name}: no schema for it`); continue; }
    if (!v(doc)) errors.push(`identity-custody golden ${name}: ${ajv.errorsText(v.errors)}`);
    for (const key of keysOf(doc)) if (isSecretName(key)) errors.push(`identity-custody golden ${name}: the key ${key} is a secret's name by fd-no-secrets`);
  }
  for (const kind of Object.keys(SCHEMAS)) if (!Object.keys(examples.golden ?? {}).some((n) => GOLDEN_SCHEMA(n) === kind)) errors.push(`identity-custody: no golden document for the ${kind} schema`);
  for (const [i, x] of (examples.invalid ?? []).entries()) {
    checked += 1;
    const v = check[x.schema];
    if (!v) { errors.push(`identity-custody invalid ${i}: no schema ${x.schema}`); continue; }
    if (!x.why) errors.push(`identity-custody invalid ${i}: no reason given`);
    if (v(x.doc)) errors.push(`identity-custody invalid ${i} (${x.why}): accepted by the ${x.schema} schema`);
  }

  const { defined, cited, codes, exportOrder } = readmeFacts(readme);
  // ic-export-accept: the KEK check comes after every check that needs no private material and right before the seal is opened.
  const ku = exportOrder.indexOf('custody_unavailable');
  const sf = exportOrder.indexOf('seal_failed');
  if (ku < 0 || sf !== ku + 1) errors.push('identity-custody README: custody_unavailable must come right before seal_failed in the export refusals (ic-export-accept)');
  for (const late of ['key_mismatch', 'custody_exists']) if (exportOrder.indexOf(late) < sf) errors.push(`identity-custody README: ${late} must come after seal_failed in the export refusals`);
  const seen = new Set();
  for (const id of defined) { if (seen.has(id)) errors.push(`identity-custody README: the rule ${id} is defined twice`); seen.add(id); }
  for (const id of cited) if (!seen.has(id)) errors.push(`identity-custody README: the rule ${id} is cited and not defined`);
  for (const id of seen) if (!cited.has(id)) errors.push(`identity-custody README: the rule ${id} is defined and never cited`);
  const schemaCodes = new Set(docs.custody.$defs.refusal.properties.code.enum);
  for (const c of codes) if (!schemaCodes.has(c)) errors.push(`identity-custody: the README's refusal ${c} is not in the refusal schema`);
  for (const c of schemaCodes) if (!codes.has(c)) errors.push(`identity-custody: the refusal schema's ${c} is not in the README`);
  checked += 1;

  // ---- part two: the profile ----
  const profileSchema = read(join(dir, 'profile.schema.json'));
  const casesSchema = read(join(dir, 'cases', 'cases.schema.json'));
  const vProfile = ajv.compile(profileSchema);
  const vCases = ajv.compile(casesSchema);
  checked += 1;
  if (!vProfile(profile)) errors.push(`identity-custody profile: ${ajv.errorsText(vProfile.errors)}`);
  for (const p of profileProblems(profile, model)) errors.push(`identity-custody ${p}`);
  if (JSON.stringify(profile.export_refusals) !== JSON.stringify(exportOrder)) errors.push(`identity-custody profile export_refusals ${JSON.stringify(profile.export_refusals)} are not the README's order ${JSON.stringify(exportOrder)}`);
  const useCodes = [...codes].filter((c) => !exportOrder.includes(c) || c === 'custody_unavailable');
  if (JSON.stringify([...(profile.use_refusals ?? [])].sort()) !== JSON.stringify(useCodes.sort())) errors.push(`identity-custody profile use_refusals ${JSON.stringify(profile.use_refusals)} are not the README's use refusals ${JSON.stringify(useCodes)}`);
  if (JSON.stringify(profile.states) !== JSON.stringify(docs.custody.$defs.state.enum)) errors.push('identity-custody profile states are not the custody schema\'s');
  for (const [k, v] of Object.entries(profile.builds_on ?? {})) if (!existsSync(join(dir, '..', '..', v))) errors.push(`identity-custody profile builds_on ${k}: no contract ${v}`);

  // ---- part two: the cases, replayed against the reference model ----
  const statusCheck = ajv.compile({ $ref: `${docs.custody.$id}#/$defs/status_view` });
  const ctx = { model, check: { audit: check.audit, status: statusCheck, export: check.export }, seen: newSeen() };
  const citedByCases = new Set();
  const ids = new Set();
  if (!cases.length) errors.push('identity-custody: no case file');
  for (const { file, doc } of cases) {
    checked += 1;
    if (!vCases(doc)) { errors.push(`identity-custody cases ${file}: ${ajv.errorsText(vCases.errors)}`); continue; }
    for (const c of doc.cases) {
      checked += 1;
      if (ids.has(c.id)) errors.push(`identity-custody cases ${file}: the case id ${c.id} is used twice`);
      ids.add(c.id);
      c.rules.forEach((r) => citedByCases.add(r));
      for (const e of replayCase(c, ctx)) errors.push(`identity-custody case ${e}`);
    }
  }
  for (const g of coverageGaps({ seen: ctx.seen, defined, cited: citedByCases, model })) errors.push(`identity-custody coverage: ${g}`);

  for (const e of errors) console.error(e);
  return { checked, failures: errors.length, errors };
}

// ---- part two: the profile, and the cases replayed against the reference model ----------------------------------------

/** Whether every member `want` names is in `have` with an equal value, at any depth (arrays element by element). */
export function subset(want, have) {
  if (want === null || typeof want !== 'object') return Object.is(want, have) || want === have;
  if (Array.isArray(want)) return Array.isArray(have) && want.length === have.length && want.every((w, i) => subset(w, have[i]));
  return have !== null && typeof have === 'object' && Object.entries(want).every(([k, v]) => subset(v, have[k]));
}

/** Steps that change the world and answer nothing a case must assert. Every other step needs an `expect`. */
export const ACTIONS = new Set(['export', 'sync', 'cut', 'heal', 'tick', 'join', 'retire', 'revoke_device', 'age_out']);
export const CARRIERS = ['broker', 'connector', 'reader', 'proxy'];
const RECOVERY_ENDS = ['no_assignment_after_recovery', 'node_key_revoked'];

/** Everything a step's answer and the world now show to anyone: answers, logs, audit, records, status views, use counts and
 * backups. Federated events are left out: a custody event carries sealed copies by design (ic-federate). */
function visible(world, got) {
  const peers = Object.values(world.peers).map((p) => ({ log: p.log, audit: p.audit, records: [...p.records.values()], uses: [...p.uses], status: Object.keys(world.devices).map((d) => p.status(d)) }));
  return JSON.stringify({ got, peers, backups: [...world.backups.values()] });
}

/**
 * One case, replayed against a fresh CustodyWorld. Returns the errors; adds to `seen` what the coverage checks count.
 * A value written `$name` is a variable an earlier step stored with `as`; `$name.field` is one of its members.
 */
export function replayCase(c, { model, check, seen }) {
  const errors = [];
  const world = new model.CustodyWorld(c.setup ?? {});
  const vars = {};
  const secrets = new Set(); // nonces and sealed values: never in an audit entry, a log, a status view or an answer
  const val = (v) => {
    if (typeof v !== 'string' || !v.startsWith('$')) return v;
    const [name, field] = v.slice(1).split('.');
    if (!(name in vars)) throw new Error(`variable ${name} is not defined before use`);
    return field ? vars[name]?.[field] : vars[name];
  };
  const deep = (v) => (Array.isArray(v) ? v.map(deep) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)])) : val(v));
  // Audit entries are checked after every step, each once, on every peer the case has known: a cold recovery replaces the
  // peers, and what the old peers wrote, before or during that step, must not escape the schema or the coverage count.
  const checkedAudit = new WeakSet();
  const knownPeers = new Set();
  const meetPeers = () => Object.values(world.peers).forEach((p) => knownPeers.add(p));
  const noteAudit = () => {
    meetPeers();
    for (const p of knownPeers) for (const e of p.audit) {
      if (checkedAudit.has(e)) continue;
      checkedAudit.add(e);
      if (!check.audit(e)) errors.push(`${c.id}: audit entry ${JSON.stringify(e)} fails the audit schema`);
      if (e.kind === 'custody_ended') seen.endedBy.add(e.ended_by);
      seen.auditKinds.add(e.kind);
    }
  };
  let stopped = false;
  c.steps.forEach((st, i) => {
    if (stopped) return;
    meetPeers();
    const where = `${c.id} step ${i + 1} (${st.do})`;
    const makesPeer = st.do === 'join' || st.do === 'recover'; // these name the peer they create
    const peer = st.peer && !makesPeer ? world.peers[st.peer] : null;
    if (st.peer && !makesPeer && !peer) { errors.push(`${where}: peer ${st.peer} is not in the world`); stopped = true; return; }
    let got;
    try {
      switch (st.do) {
        case 'assign': got = peer.assign({ device: st.device, user: st.user, maySend: st.may_send ?? true }); break;
        case 'export': {
          got = world.makeExport({ device: st.device, jobPeer: st.peer, jobId: val(st.job), tamper: deep(st.tamper ?? {}) });
          for (const [k, v] of Object.entries(deep(st.mutate ?? {}))) got[k] = v;
          secrets.add(got.nonce); secrets.add(got.sealed_key?.ciphertext); secrets.add(got.sealed_key?.enc);
          break;
        }
        case 'deliver': {
          let x = val(st.export);
          if (st.via) {
            if (!CARRIERS.includes(st.via)) { errors.push(`${where}: unknown carrier ${st.via}`); return; }
            const bytes = JSON.stringify(x);
            if (world.opensWith(x.sealed_key, `carrier:${st.via}`)) errors.push(`${where}: the ${st.via} can open the export's seal (ic-carriers-blind)`);
            const out = world.carry(st.via, bytes);
            if (out !== bytes) errors.push(`${where}: the ${st.via} changed the export in transit (ic-carriers-blind)`);
            x = JSON.parse(out);
            seen.carriers.add(st.via);
          }
          // a refusal other than malformed is one the recipient reaches after the shape: the export must be one a strict reader's schema accepts (ic-export-accept)
          if (st.expect?.refused !== 'malformed' && !check.export(x)) errors.push(`${where}: the export fails the export schema yet is expected to reach ${st.expect?.refused ?? 'acceptance'}: ${check.export.errors.map((e) => `${e.instancePath} ${e.message}`).join('; ')}`);
          const opened = peer.opened;
          got = peer.acceptExport(x);
          const at = model.EXPORT_REFUSALS.indexOf(got.refused);
          if (at >= 0 && at < model.EXPORT_REFUSALS.indexOf('seal_failed') && peer.opened !== opened) errors.push(`${where}: refused ${got.refused} after opening the seal (ic-export-accept)`);
          if (got.refused) seen.exportRefusals.add(got.refused);
          break;
        }
        case 'sync': got = world.sync(); break;
        case 'cut': world.cut(st.a, st.b); break;
        case 'heal': world.heal(st.a, st.b); break;
        case 'tick': world.advance(st.seconds); break;
        case 'join': got = world.join(st.peer); break;
        case 'retire': got = world.retire(st.peer); break;
        case 'revoke_device': got = world.revokeDevice(st.device); break;
        case 'use': got = peer.use({ device: st.device, use: st.use, forUser: st.user }); if (got.refused) seen.useRefusals.add(got.refused); break;
        case 'send': got = peer.startSend({ device: st.device, forUser: st.user }); break;
        case 'transmit': got = peer.transmit(val(st.attempt)); if (got.refused) seen.useRefusals.add(got.refused); break;
        case 'counts': got = peer.countsFor(st.device); break;
        case 'status': {
          got = peer.status(st.device, st.actor);
          if (got && !got.refused) {
            if (!check.status(got)) errors.push(`${where}: the status view fails its schema`);
            seen.states.add(got.state);
          }
          break;
        }
        case 'end': got = peer.endAssignment({ device: st.device, how: st.how, by: st.by }); break;
        case 'kek_lost': got = peer.loseKek(); break;
        case 'rotate': got = peer.rotateKek(); break;
        case 'keks': got = peer.keks(); break;
        case 'backup': got = world.backup(st.peer, st.name); break;
        case 'age_out': world.ageOut(st.name); break;
        case 'recover': got = world.recover({ backup: st.backup, peer: st.peer, kek: st.kek }); break;
        case 'confirm': got = world.confirm({ device: st.device, peer: st.peer }); break;
        case 'audit': {
          const entries = peer.audit;
          got = { counts: Object.fromEntries([...new Set(entries.map((e) => e.kind))].map((k) => [k, entries.filter((e) => e.kind === k).length])) };
          for (const want of st.includes ?? []) if (!entries.some((e) => subset(deep(want), e))) errors.push(`${where}: no audit entry matches ${JSON.stringify(want)}`);
          if (!st.includes && !st.expect) errors.push(`${where}: an audit read that asserts nothing`);
          break;
        }
        default: errors.push(`${where}: unknown step`); stopped = true; return;
      }
    } catch (e) {
      errors.push(`${where}: ${e.message}`); // the case stops here: later steps would run on what this one never made
      stopped = true;
      return;
    }
    seen.steps.add(st.do);
    if (st.as) vars[st.as] = got;
    if (st.expect !== undefined) {
      const want = deep(st.expect);
      if (!subset(want, got)) errors.push(`${where}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
    } else if (!ACTIONS.has(st.do) && st.do !== 'audit') errors.push(`${where}: a step that asserts nothing`);
    // ic-no-other-use, ic-audit-no-material: no private key anywhere anyone can read; no nonce or sealed value outside the events.
    const shown = visible(world, st.do === 'export' ? null : got);
    if (shown.includes(model.PRIVATE_MARK)) errors.push(`${where}: private key material is visible (ic-no-other-use)`);
    for (const s of secrets) if (s && shown.includes(s)) errors.push(`${where}: a nonce or sealed value is visible outside the events (ic-audit-no-material)`);
    noteAudit();
  });
  noteAudit(); // a case stopped by an error still has its audit entries checked
  return errors;
}

/** Coverage over every case: rules cited, refusals, states, ends and carriers reached. */
export function coverageGaps({ seen, defined, cited, model }) {
  const gaps = [];
  for (const r of defined) if (!cited.has(r)) gaps.push(`the rule ${r} is cited by no case`);
  for (const r of cited) if (!defined.includes(r)) gaps.push(`a case cites ${r}, which the README does not define`);
  for (const code of model.EXPORT_REFUSALS) if (!seen.exportRefusals.has(code)) gaps.push(`no case reaches the export refusal ${code}`);
  for (const code of model.USE_REFUSALS) if (!seen.useRefusals.has(code)) gaps.push(`no case reaches the use refusal ${code}`);
  for (const s of model.STATES) if (!seen.states.has(s)) gaps.push(`no status view shows the state ${s}`);
  for (const e of [...model.ENDED_BY, ...RECOVERY_ENDS]) if (!seen.endedBy.has(e)) gaps.push(`no case ends custody by ${e}`);
  for (const v of CARRIERS) if (!seen.carriers.has(v)) gaps.push(`no export is carried by the ${v}`);
  return gaps;
}

export const newSeen = () => ({ exportRefusals: new Set(), useRefusals: new Set(), states: new Set(), endedBy: new Set(), carriers: new Set(), steps: new Set(), auditKinds: new Set() });

/** The profile against the reference model: one source of truth for the version, suite, states, uses, ends and both orders. */
export function profileProblems(profile, model) {
  const out = [];
  const same = (name, a, b) => { if (JSON.stringify(a) !== JSON.stringify(b)) out.push(`profile ${name} is ${JSON.stringify(a)}, the reference model has ${JSON.stringify(b)}`); };
  same('contract', `${profile.contract}/${profile.version}`, model.CONTRACT);
  same('suite', profile.suite, model.SUITE);
  same('states', profile.states, model.STATES);
  same('uses', profile.uses, model.USES);
  same('ended_by', profile.ended_by, model.ENDED_BY);
  same('export_refusals', profile.export_refusals, model.EXPORT_REFUSALS);
  same('use_refusals', profile.use_refusals, model.USE_REFUSALS);
  return out;
}
