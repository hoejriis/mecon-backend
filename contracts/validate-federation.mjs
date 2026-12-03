// Validates the federation contract (contracts/federation/v1): the profile against its schema and the reference, the
// event, page, request, entity and registry schemas against golden and negative examples, the case files against their
// schema, and a replay of every case against the fake world of federation-reference.mjs. A case that could pass without
// proving anything is refused: a step with no expectation, a case that does not end on an assertion, a case citing no rule
// or a rule that does not exist. The no-duplicate-transmission invariant of the cross-peer sends contract is checked after
// every step. Every rule, every entity kind and every refusal of the profile must be asserted by a case. Called from
// validate.mjs.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {
  World, CONTRACT_VERSION, STALE_AUTHZ_S, SKEW_S, NONCE_TTL_S, PAGE_DEFAULT, PAGE_MAX, KINDS, NOT_FEDERATED, SECRET_FIELD_RULE, isSecretName, REFUSALS, GRANT_OPS, CONFIRMATION_ACTION, attemptKey,
} from './federation-reference.mjs';
import { subset } from './validate-broker.mjs';

const ACTION_ONLY = new Set(['cut', 'heal', 'advance', 'spoof', 'sync']);
const refusalSet = new Set(REFUSALS);

/** Replays one case; returns a list of mismatch messages and the refusals the case asserted. */
export function replayCase(c) {
  const errors = [];
  const world = new World(c.setup);
  const peer = (id) => world.peers[id];
  const at = (i, s) => `${c.id} step ${i + 1} (${s.do})`;
  const keyFor = (s) => attemptKey({ deployment_id: world.deployment_id, identity_id: s.identity ?? 'ident-1', client_attempt_id: s.attempt });
  const find = (p, id) => peer(p).index.get(id);
  c.steps.forEach((st, i) => {
    let r;
    switch (st.do) {
      case 'emit': r = peer(st.peer).emit({ kind: st.kind, entity: st.entity, op: st.op, data: st.data, extra: st.extra }); break;
      case 'inject': {
        const ev = st.event ? JSON.parse(JSON.stringify(st.event)) : { ...JSON.parse(JSON.stringify(find(st.from, st.id))), ...(st.set ?? {}) };
        r = { outcome: peer(st.peer).accept(ev) };
        break;
      }
      case 'pull': if (st.cursor !== undefined) peer(st.peer).cursors[st.from] = st.cursor; r = peer(st.peer).pull(st.from, { limit: st.limit, max_pages: st.max_pages, ...(st.auth ?? {}) }); break;
      case 'sync': r = world.sync({ limit: st.limit }); break;
      case 'cut': world.cut(st.a, st.b); r = {}; break;
      case 'heal': world.heal(st.a, st.b); r = {}; break;
      case 'advance': world.advance(st.seconds); r = {}; break;
      case 'spoof': world.spoof[st.to] = st.by; r = {}; break;
      case 'compact': r = peer(st.peer).compact(); break;
      case 'upgrade': r = peer(st.peer).upgrade({ version: st.version, kinds: st.kinds }); break;
      case 'catalogue': r = peer(st.peer).setCatalogue(st); break;
      case 'state': {
        const e = peer(st.peer).entry(st.kind, st.entity);
        r = e ? { found: true, deleted: e.deleted, event_id: e.event.id, ...(e.deleted ? {} : { value: e.event.data }), ...(st.fields ? Object.fromEntries(st.fields.map((f) => [f, e.event[f]])) : {}) } : { found: false };
        break;
      }
      case 'agree': {
        const digests = new Set(st.peers.map((p) => peer(p).digest()));
        r = { equal: digests.size === 1, distinct: digests.size };
        break;
      }
      case 'log': { const p = peer(st.peer); r = { length: p.log.length, ids: p.log.map((e) => e.id), held: p.folded().held, excluded: p.folded().excluded, epoch: p.epoch }; break; }
      case 'have': r = { have: peer(st.peer).have(st.origin) }; break;
      case 'authz': r = peer(st.peer).authz(st.op, st.user); break;
      case 'credential': r = peer(st.peer).credentialCheck(st.id); break;
      case 'age': r = { authz_age_s: peer(st.peer).authzAge(), isolated: peer(st.peer).isolated() }; break;
      case 'retire': r = peer(st.peer).retire(st.target, st.confirmation); break;
      case 'finish': r = peer(st.peer).finishRetirement(st.target); break;
      case 'wipe': { const p = peer(st.peer); r = p.wipe(); r = { ...r, log_length: p.log.length, entries: p.folded().state.size, serves: !p.wiped }; break; }
      case 'registry': r = { state: peer(st.peer).registryState(st.target) ?? null }; break;
      case 'converge_random': {
        const all = new Map();
        for (const p of Object.values(world.peers)) for (const e of p.log) all.set(e.id, e);
        const first = Object.values(world.peers)[0];
        const spec = { id: 'peer-replay', peer: { version: first.version, extra_kinds: [...first.known.keys()].filter((k) => !(k in KINDS)) }, origins: Object.keys(world.peers) };
        const digests = new Set();
        for (let seed = 1; seed <= st.orders; seed++) digests.add(world.replayShuffled([...all.values()], seed, spec));
        const peerDigests = new Set(Object.values(world.peers).map((p) => p.digest()));
        r = { orders: st.orders, events: all.size, distinct_states: digests.size, equals_peers: digests.size === 1 && peerDigests.size === 1 && digests.has([...peerDigests][0]) };
        break;
      }
      case 'attempt': r = peer(st.peer).attemptStart({ attempt: st.attempt, identity: st.identity, tier: st.tier, extra: st.extra }); break;
      case 'attempt_set': r = peer(st.peer).attemptSet(keyFor(st), st.set); break;
      case 'decide': { const d = peer(st.peer).decide(keyFor(st)); const d0 = peer(st.peer).decide(keyFor(st), { ignorePointers: true }); r = { ...d, same_without_pointers: d.transmit === d0.transmit && d.reason === d0.reason && d.yield_to === d0.yield_to }; break; }
      case 'dispatch': r = peer(st.peer).dispatch(keyFor(st)); break;
      case 'stored': { const rec = peer(st.peer).attemptRecords(keyFor(st)).get(st.from); r = rec ? { found: true, ...rec } : { found: false }; break; }
      case 'rf': { const sent = world.rf.filter((t) => t.key === keyFor(st)); r = { count: sent.length, peers: sent.map((t) => t.peer) }; break; }
      default: errors.push(`${at(i, st)}: unknown step`); return;
    }
    if (!st.expect) {
      if (!ACTION_ONLY.has(st.do)) errors.push(`${at(i, st)}: a step that asserts nothing`);
    } else if (!subset(st.expect, r)) errors.push(`${at(i, st)}: expected ${JSON.stringify(st.expect)}, got ${JSON.stringify(r)}`);
    const counts = new Map();
    for (const t of world.rf) counts.set(t.key, (counts.get(t.key) ?? 0) + 1);
    for (const [key, n] of counts) if (n > 1) errors.push(`${at(i, st)}: the no-duplicate invariant is broken: ${key} was sent ${n} times`);
  });
  if (!c.steps[c.steps.length - 1].expect) errors.push(`${c.id}: the last step asserts nothing`);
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
/** Every string in a value, keys and values. */
const strings = (v, out = new Set()) => {
  if (typeof v === 'string') out.add(v);
  else if (Array.isArray(v)) v.forEach((c) => strings(c, out));
  else if (v && typeof v === 'object') for (const [k, c] of Object.entries(v)) { out.add(k); strings(c, out); }
  return out;
};

export function validateFederation(dir = 'federation/v1') {
  let checked = 0;
  let failures = 0;
  const fail = (m) => { failures++; console.error('FAIL', `federation/v1: ${m}`); };
  const ok = (m) => { checked++; console.log('ok  ', `federation/v1/${m}`); };
  const readJson = (p) => JSON.parse(readFileSync(join(dir, p), 'utf8'));
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);

  const profile = readJson('profile.json');
  if (!ajv.compile(readJson('profile.schema.json'))(profile)) { fail('profile.json does not match profile.schema.json'); return { checked, failures, cases: 0 }; }
  ok('profile.json');
  if (profile.version !== CONTRACT_VERSION) fail(`profile.json version ${profile.version} is not the reference's ${CONTRACT_VERSION}`);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  if (!same(profile.parameters, { stale_authz_s: STALE_AUTHZ_S, skew_s: SKEW_S, nonce_ttl_s: NONCE_TTL_S, page_default: PAGE_DEFAULT, page_max: PAGE_MAX })) fail('profile.json parameters differ from the reference');
  if (!same(profile.kinds.map((k) => k.kind), Object.keys(KINDS))) fail('profile.json kinds differ from the reference');
  for (const k of profile.kinds) {
    const r = KINDS[k.kind];
    if (!r || k.merge !== r.merge || k.tombstone !== r.tombstone || (k.terminal ?? null) !== (r.terminal ?? null)) fail(`profile.json kind ${k.kind} differs from the reference`);
  }
  if (!same(profile.not_federated.map((n) => n.item), NOT_FEDERATED)) fail('profile.json not_federated differs from the reference');
  if (profile.secret_field_rule !== SECRET_FIELD_RULE) fail('profile.json secret_field_rule differs from the reference');
  if (!same(profile.refusals, REFUSALS)) fail('profile.json refusals differ from the reference');
  if (!same(profile.grant_operations, GRANT_OPS)) fail('profile.json grant_operations differ from the reference');
  if (profile.retirement.confirmation_action !== CONFIRMATION_ACTION) fail('profile.json confirmation action differs from the reference');
  for (const [k, v] of Object.entries(profile.builds_on)) if (!existsSync(v)) fail(`builds_on.${k}: ${v} is not a contract directory`);
  const ruleIds = new Set();
  for (const r of profile.rules) { if (ruleIds.has(r.id)) fail(`rule id repeats: ${r.id}`); ruleIds.add(r.id); }
  for (const d of profile.decisions) for (const r of d.rules) if (!ruleIds.has(r)) fail(`decision ${d.id} cites a rule that does not exist: ${r}`);

  // Schemas, golden documents and documents each schema must refuse.
  const ex = readJson('fixtures/examples.json');
  const loaded = {};
  const compile = (file, def) => {
    if (!loaded[file]) { loaded[file] = readJson(`schemas/${file}`); ajv.addSchema(loaded[file]); }
    return ajv.compile(def ? { $ref: `${loaded[file].$id}#/$defs/${def}` } : loaded[file]);
  };
  const eventValid = compile('event.schema.json');
  const entityValid = Object.fromEntries(Object.keys(ex.entities).map((k) => [k, compile('entities.schema.json', k)]));
  const pageValid = compile('page.schema.json', 'events_page');
  const snapValid = compile('page.schema.json', 'snapshot_page');
  const authValid = compile('request-auth.schema.json');
  const peerValid = compile('registry.schema.json');
  const attemptValid = ajv.compile(JSON.parse(readFileSync('cross-peer-sends/v1/schemas/attempt-record.schema.json', 'utf8')));
  for (const [kind, e] of Object.entries(ex.events)) {
    if (!eventValid(e)) fail(`the golden ${kind} event does not match its schema: ${JSON.stringify(eventValid.errors)}`);
  }
  for (const kind of Object.keys(KINDS)) if (!ex.events[kind]) fail(`no golden event of the kind ${kind}`);
  for (const [kind, data] of Object.entries(ex.entities)) {
    if (!entityValid[kind](data)) fail(`the golden ${kind} data does not match its schema: ${JSON.stringify(entityValid[kind].errors)}`);
    if (JSON.stringify(ex.events[kind]?.data) !== JSON.stringify(data)) fail(`the golden ${kind} event does not carry the golden ${kind} data`);
    if (hasSecretName(data)) fail(`the golden ${kind} data carries a secret field name`);
  }
  if (!attemptValid(ex.events.attempt.data)) fail('the golden attempt event does not carry a record of the cross-peer sends schema');
  for (const name of ['event_with_new_fields', 'event_of_new_kind', 'event_of_new_operation']) if (!eventValid(ex[name])) fail(`${name} must match the event schema (a reader holds or ignores it)`);
  if (!pageValid(ex.events_page)) fail(`the golden events page does not match its schema: ${JSON.stringify(pageValid.errors)}`);
  if (!snapValid(ex.snapshot_page)) fail(`the golden snapshot page does not match its schema: ${JSON.stringify(snapValid.errors)}`);
  if (!authValid(ex.request_auth)) fail(`the golden request does not match its schema: ${JSON.stringify(authValid.errors)}`);
  for (const [name, doc] of Object.entries(ex.registry)) if (!peerValid(doc)) fail(`the golden registry data ${name} does not match its schema: ${JSON.stringify(peerValid.errors)}`);
  for (const [name, doc] of Object.entries(ex.invalid.events)) if (eventValid(doc)) fail(`the event schema must refuse ${name}`);
  for (const [name, doc] of Object.entries(ex.invalid.pages)) if (pageValid(doc)) fail(`the page schema must refuse ${name}`);
  for (const [name, doc] of Object.entries(ex.invalid.requests)) if (authValid(doc)) fail(`the request schema must refuse ${name}`);
  for (const [name, doc] of Object.entries(ex.invalid.registry)) if (peerValid(doc)) fail(`the registry schema must refuse ${name}`);
  for (const [name, d] of Object.entries(ex.invalid.entities)) if (entityValid[d.kind](d.data)) fail(`the ${d.kind} schema must refuse ${name}`);
  const nInvalid = Object.values(ex.invalid).reduce((n, g) => n + Object.keys(g).length, 0);
  ok(`schemas/ and fixtures/examples.json (${Object.keys(ex.events).length} golden events, ${nInvalid} documents refused)`);
  scan('fixtures/examples.json', JSON.stringify(ex), fail);
  scan('profile.json', JSON.stringify(profile), fail);

  const readme = readFileSync(join(dir, 'README.md'), 'utf8');
  scan('README.md', readme, fail);
  const caseFiles = readdirSync(join(dir, 'cases')).filter((f) => f.endsWith('.json') && f !== 'cases.schema.json').sort();
  const schemaFiles = readdirSync(join(dir, 'schemas')).filter((f) => f.endsWith('.json')).sort();
  const allFiles = ['profile.json', 'profile.schema.json', ...schemaFiles.map((f) => `schemas/${f}`), 'fixtures/examples.json', 'cases/cases.schema.json', ...caseFiles.map((f) => `cases/${f}`)];
  for (const f of allFiles) if (!readme.includes(`\`${f}\``)) fail(`README.md does not reference ${f}`);
  for (const r of profile.rules) if (!readme.includes(`\`${r.id}\``)) fail(`README.md does not state the rule ${r.id}`);
  for (const d of profile.decisions) if (!readme.includes(`\`${d.id}\``)) fail(`README.md does not state the decision ${d.id}`);
  for (const k of profile.kinds) if (!readme.includes(`\`${k.kind}\``)) fail(`README.md does not state the kind ${k.kind}`);
  for (const n of profile.not_federated) if (!readme.includes(`\`${n.item}\``)) fail(`README.md does not state that ${n.item} is not federated`);
  for (const r of profile.refusals) if (!readme.includes(`\`${r}\``)) fail(`README.md does not state the refusal ${r}`);
  if (!/## Open choices for the owner\n\n(None|\|)/.test(readme)) fail('README.md has no "Open choices for the owner" section');
  if (profile.open_choices.length) fail('profile.json still has open choices; they are decided or the contract is not ready');
  for (const d of profile.decided) { if (!readme.includes(`"${d.answer}"`) || !readme.includes(d.question)) fail(`README.md does not state the decision ${d.id} with the owner's answer`); for (const r of d.rules) if (!ruleIds.has(r)) fail(`decided ${d.id} cites a rule that does not exist: ${r}`); }
  ok('README.md references every file, rule, decision, kind and refusal; no unreserved host name, address, issue number, private name or token');

  const caseSchema = ajv.compile(readJson('cases/cases.schema.json'));
  const seen = new Set();
  const cited = new Set();
  const asserted = new Set();
  const kindsUsed = new Set();
  let caseCount = 0;
  for (const f of caseFiles) {
    const doc = readJson(`cases/${f}`);
    const b0 = failures;
    scan(`cases/${f}`, JSON.stringify(doc), fail);
    if (!caseSchema(doc)) { fail(`cases/${f}: ${JSON.stringify(caseSchema.errors)}`); continue; }
    if (doc.contract !== `mecon-federation/${profile.version}`) fail(`cases/${f}: contract ${doc.contract} is not ${profile.version}`);
    for (const c of doc.cases) {
      caseCount++;
      if (seen.has(c.id)) fail(`${c.id}: id repeats`);
      seen.add(c.id);
      for (const r of c.rules) { if (!ruleIds.has(r)) fail(`${c.id} cites a rule that does not exist: ${r}`); cited.add(r); }
      let replayed;
      try { replayed = replayCase(c); } catch (err) { replayed = [`${c.id}: the replay crashed: ${err.message}`]; }
      for (const m of replayed) fail(m);
      for (const s of c.steps) {
        for (const x of strings(s.expect ?? {})) if (refusalSet.has(x)) asserted.add(x);
        if (s.do === 'emit' || s.do === 'inject') { if (s.kind) kindsUsed.add(s.kind); if (s.event?.kind) kindsUsed.add(s.event.kind); }
        if (s.do === 'attempt') kindsUsed.add('attempt');
        if (s.do === 'retire') kindsUsed.add('peer');
      }
    }
    if (failures === b0) ok(`cases/${f} (${doc.cases.length} cases)`);
  }
  for (const r of ruleIds) if (!cited.has(r)) fail(`no case exercises the rule ${r}`);
  for (const k of Object.keys(KINDS)) if (!kindsUsed.has(k)) fail(`no case makes an event of the kind ${k}`);
  for (const x of REFUSALS) if (!asserted.has(x)) fail(`no case asserts the refusal ${x}`);
  for (const k of NOT_FEDERATED) if (!JSON.stringify(caseFiles.map((f) => readJson(`cases/${f}`))).includes(`"${k}"`)) fail(`no case offers a ${k} to a peer`);
  if (caseCount < 30) fail(`only ${caseCount} cases; the contract needs at least 30`);
  ok(`every rule is cited, every kind is exercised and every refusal is asserted (${caseCount} cases)`);
  return { checked, failures, cases: caseCount };
}
const hasSecretName = (v) => (v && typeof v === 'object' ? Object.entries(v).some(([k, c]) => isSecretName(k) || hasSecretName(c)) : false);

if (process.argv[1]?.endsWith('validate-federation.mjs')) {
  const r = validateFederation();
  console.log(`${r.checked} checks, ${r.failures} failures`);
  process.exit(r.failures ? 1 : 0);
}
