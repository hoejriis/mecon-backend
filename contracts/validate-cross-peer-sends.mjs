// Validates the cross-peer sends contract (contracts/cross-peer-sends/v1): the profile against its schema and the
// reference, the record schema against golden and negative examples, the case files against their schema, and a replay of
// every case against the fake world of cross-peer-sends-reference.mjs. A case that could pass without proving anything is
// refused: a step with no expectation, a case that does not end on an assertion, a case that never reads the radio log, a
// case citing no rule or a rule that does not exist. The no-duplicate invariant is checked after every step of every case:
// no attempt is sent twice unless the case names it as the one that shows the residual risk. Every rule, state and
// no-transmit reason of the profile must be asserted by a case. Called from validate.mjs.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { World, request, keyOf, CONTRACT_VERSION, TIERS, KNOWN_STATES, NO_TRANSMIT_REASONS, SELECTION_RULE } from './cross-peer-sends-reference.mjs';
import { subset } from './validate-broker.mjs';

const ACTION_ONLY = new Set(['cut', 'heal', 'sync', 'forge']);

/** Replays one case; returns a list of mismatch messages. */
export function replayCase(c) {
  const errors = [];
  const world = new World(c.setup);
  const peer = (id) => world.peers[id];
  const at = (i, s) => `${c.id} step ${i + 1} (${s.do})`;
  const keyFor = (s) => keyOf({ deployment_id: world.deployment_id, identity_id: s.identity ?? 'ident-1', client_attempt_id: s.attempt });
  const allowed = new Set(c.allow_duplicate ?? []);
  c.steps.forEach((st, i) => {
    let r;
    switch (st.do) {
      case 'post': r = peer(st.peer).post(request(world, st), { dispatch: st.dispatch, answer: st.answer }); break;
      case 'dispatch': r = peer(st.peer).dispatch(keyFor(st)); break;
      case 'origin': {
        const p = peer(st.peer);
        const set = st.kind === 'companion' ? p.companions : p.gateways;
        if (st.op === 'connect') set.add(st.device); else set.delete(st.device);
        r = { transmitted: p.originChanged() };
        break;
      }
      case 'cut': world.cut(st.a, st.b); r = {}; break;
      case 'heal': world.heal(st.a, st.b); r = {}; break;
      case 'sync': r = world.sync(); break;
      case 'read': { const v = peer(st.peer).view(keyFor(st)); r = v ? { found: true, ...v } : { found: false }; break; }
      case 'rf': {
        const sent = world.rfOf(keyFor(st));
        r = { count: sent.length, peers: sent.map((t) => t.peer), via: sent.map((t) => t.via) };
        break;
      }
      case 'stored': { const rec = peer(st.peer).records.get(keyFor(st))?.get(st.from); r = rec ? { found: true, ...rec } : { found: false }; break; }
      case 'forge': { const rec = peer(st.peer).own(keyFor(st)); Object.assign(rec, st.set); rec.rev += 1; r = {}; break; }
      default: errors.push(`${at(i, st)}: unknown step`); return;
    }
    if (!st.expect) {
      if (!ACTION_ONLY.has(st.do)) errors.push(`${at(i, st)}: a step that asserts nothing`);
    } else if (!subset(st.expect, r)) errors.push(`${at(i, st)}: expected ${JSON.stringify(st.expect)}, got ${JSON.stringify(r)}`);
    // The invariant, after every step: an attempt is sent at most once, unless the case is the one showing the residual risk.
    const counts = new Map();
    for (const t of world.rf) counts.set(t.key, (counts.get(t.key) ?? 0) + 1);
    for (const [key, n] of counts) if (n > 1 && ![...allowed].some((a) => key.endsWith(`/${a}`))) errors.push(`${at(i, st)}: the no-duplicate invariant is broken: ${key} was sent ${n} times`);
  });
  if (!c.steps[c.steps.length - 1].expect) errors.push(`${c.id}: the last step asserts nothing`);
  if (!c.steps.some((s) => s.do === 'rf')) errors.push(`${c.id}: no step reads the radio log`);
  return errors;
}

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

export function validateCrossPeerSends(dir = 'cross-peer-sends/v1') {
  let checked = 0;
  let failures = 0;
  const fail = (m) => { failures++; console.error('FAIL', `cross-peer-sends/v1: ${m}`); };
  const ok = (m) => { checked++; console.log('ok  ', `cross-peer-sends/v1/${m}`); };
  const readJson = (p) => JSON.parse(readFileSync(join(dir, p), 'utf8'));
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);

  const profile = readJson('profile.json');
  if (!ajv.compile(readJson('profile.schema.json'))(profile)) { fail('profile.json does not match profile.schema.json'); return { checked, failures, cases: 0 }; }
  ok('profile.json');
  if (profile.version !== CONTRACT_VERSION) fail(`profile.json version ${profile.version} is not the reference's ${CONTRACT_VERSION}`);
  if (profile.selection_rule !== SELECTION_RULE) fail('profile.json selection_rule differs from the reference');
  if (JSON.stringify(profile.tiers) !== JSON.stringify(TIERS)) fail('profile.json tiers differ from the reference');
  if (JSON.stringify(profile.states) !== JSON.stringify(KNOWN_STATES)) fail('profile.json states differ from the reference');
  if (JSON.stringify(profile.no_transmit_reasons) !== JSON.stringify(NO_TRANSMIT_REASONS)) fail('profile.json no_transmit_reasons differ from the reference');
  for (const [k, v] of Object.entries(profile.builds_on)) if (!existsSync(v)) fail(`builds_on.${k}: ${v} is not a contract directory`);
  const ruleIds = new Set();
  for (const r of profile.rules) { if (ruleIds.has(r.id)) fail(`rule id repeats: ${r.id}`); ruleIds.add(r.id); }
  for (const d of profile.decisions) for (const r of d.rules) if (!ruleIds.has(r)) fail(`decision ${d.id} cites a rule that does not exist: ${r}`);
  const recSchema = readJson('schemas/attempt-record.schema.json');
  const recValid = ajv.compile(recSchema);
  const ex = readJson('fixtures/examples.json');
  if (!recValid(ex.record)) fail(`the golden record does not match its schema: ${JSON.stringify(recValid.errors)}`);
  if (!recValid(ex.record_with_new_fields)) fail('a record with fields the schema does not name must match it (a reader ignores them)');
  if (!recValid(ex.record_in_new_state)) fail('a record in a state this version does not know must match the schema (a reader holds)');
  for (const [name, doc] of Object.entries(ex.invalid)) if (recValid(doc)) fail(`the schema must refuse ${name}`);
  ok(`schemas/attempt-record.schema.json and fixtures/examples.json (${Object.keys(ex.invalid).length} documents refused)`);
  scan('fixtures/examples.json', JSON.stringify(ex), fail);
  scan('profile.json', JSON.stringify(profile), fail);

  const readme = readFileSync(join(dir, 'README.md'), 'utf8');
  scan('README.md', readme, fail);
  const caseFiles = readdirSync(join(dir, 'cases')).filter((f) => f.endsWith('.json') && f !== 'cases.schema.json').sort();
  const allFiles = ['profile.json', 'profile.schema.json', 'schemas/attempt-record.schema.json', 'fixtures/examples.json', 'cases/cases.schema.json', ...caseFiles.map((f) => `cases/${f}`)];
  for (const f of allFiles) if (!readme.includes(`\`${f}\``)) fail(`README.md does not reference ${f}`);
  for (const r of profile.rules) if (!readme.includes(`\`${r.id}\``)) fail(`README.md does not state the rule ${r.id}`);
  for (const d of profile.decisions) if (!readme.includes(`\`${d.id}\``)) fail(`README.md does not state the decision ${d.id}`);
  if (!/## Open choices for the owner\n\n(None|\|)/.test(readme)) fail('README.md has no "Open choices for the owner" section');
  ok('README.md references every file, rule and decision; no unreserved host name, address, issue number, private name or token');

  const caseSchema = ajv.compile(readJson('cases/cases.schema.json'));
  const seen = new Set();
  const cited = new Set();
  const asserted = { states: new Set(), reasons: new Set(), status: new Set(), vias: new Set() };
  let caseCount = 0;
  for (const f of caseFiles) {
    const doc = readJson(`cases/${f}`);
    const b0 = failures;
    scan(`cases/${f}`, JSON.stringify(doc), fail);
    if (!caseSchema(doc)) { fail(`cases/${f}: ${JSON.stringify(caseSchema.errors)}`); continue; }
    if (doc.contract !== `mecon-cross-peer-sends/${profile.version}`) fail(`cases/${f}: contract ${doc.contract} is not ${profile.version}`);
    for (const c of doc.cases) {
      caseCount++;
      if (seen.has(c.id)) fail(`${c.id}: id repeats`);
      seen.add(c.id);
      for (const r of c.rules) { if (!ruleIds.has(r)) fail(`${c.id} cites a rule that does not exist: ${r}`); cited.add(r); }
      let replayed;
      try { replayed = replayCase(c); } catch (err) { replayed = [`${c.id}: the replay crashed: ${err.message}`]; }
      for (const m of replayed) fail(m);
      for (const s of c.steps) {
        const e = s.expect ?? {};
        if (typeof e.state === 'string') asserted.states.add(e.state);
        if (typeof e.attempt?.state === 'string') asserted.states.add(e.attempt.state);
        if (s.do === 'dispatch' && typeof e.reason === 'string') asserted.reasons.add(e.reason);
        if (s.do === 'post' && e.status === 409) asserted.status.add('conflict');
        for (const v of e.via ?? []) asserted.vias.add(v);
        if (e.via && typeof e.via === 'string') asserted.vias.add(e.via);
      }
      if (c.allow_duplicate && !c.steps.some((s) => s.do === 'rf' && s.expect?.count > 1)) fail(`${c.id}: allows a duplicate and never asserts one`);
    }
    if (failures === b0) ok(`cases/${f} (${doc.cases.length} cases)`);
  }
  for (const r of ruleIds) if (!cited.has(r)) fail(`no case exercises the rule ${r}`);
  for (const s of profile.states) if (!asserted.states.has(s)) fail(`no case asserts the state ${s}`);
  for (const s of profile.no_transmit_reasons) if (!asserted.reasons.has(s)) fail(`no case asserts the no-transmit reason ${s}`);
  for (const s of ['companion', 'gateway']) if (!asserted.vias.has(s)) fail(`no case asserts a transmission through a ${s}`);
  if (!asserted.status.has('conflict')) fail('no case asserts the conflict answer');
  ok(`every rule is cited and every state and no-transmit reason is asserted (${caseCount} cases)`);
  return { checked, failures, cases: caseCount };
}

if (process.argv[1]?.endsWith('validate-cross-peer-sends.mjs')) {
  const r = validateCrossPeerSends();
  console.log(`${r.checked} checks, ${r.failures} failures`);
  process.exit(r.failures ? 1 : 0);
}
