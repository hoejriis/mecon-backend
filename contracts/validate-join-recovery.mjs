// Validates the join and recovery contract (contracts/join-recovery/v1): the profile against its schema and the reference, the
// invitation, join, package, retirement and recovery schemas against golden and negative examples, the case files against their
// schema, and a replay of every case against the fake world of join-recovery-reference.mjs. A case that could pass without proving
// anything is refused: a step with no expectation, a case that does not end on an assertion, a case citing no rule or a rule that
// does not exist. Four invariants are checked after every step: a pairing code never appears in any peer's log, a Proxy is listed
// only for a Local Backend, a wiped peer holds nothing, and every authority set a peer holds is signed by the root its catalogue
// names and lists exactly the full instances that catalogue lists. Every rule and every refusal of the profile must be asserted by a case.
// Called from validate.mjs.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {
  JoinWorld, Joiner, Device, chooseCatalogue, recoveryMarkerOk, fingerprintOf, FINGERPRINT_PATTERN, CONTRACT_VERSION, PARAMS, REFUSALS, CODE_PATTERN, CODE_ALPHABET, FULL_KINDS, ACTIONS, MOVES, profileOf, makePackage, openPackage, invitationFromPackage, pub, deploymentIdOf, canon,
  DOMAINS, verifyDomain, managerIdOf, hexOf, fwDeploymentId, openRoot,
} from './join-recovery-reference.mjs';
import { subset } from './validate-broker.mjs';
import { sha } from './endpoint-discovery-reference.mjs';

const ACTION_ONLY = new Set(['advance', 'cut', 'heal', 'down', 'up', 'joiner', 'forge', 'unforge', 'sync', 'forge_backup', 'tamper_package', 'device', 'factory_reset', 'grind']);
const refusalSet = new Set(REFUSALS);
const clone = (v) => JSON.parse(JSON.stringify(v));

/** Replays one case; returns a list of mismatch messages. */
export function replayCase(c) {
  const errors = [];
  const world = new JoinWorld(c.setup);
  const peer = (id) => world.peers[id];
  const issued = new Set();
  const at = (i, s) => `${c.id} step ${i + 1} (${s.do})`;
  const wrongCode = 'ZZZZ-ZZZZ-ZZZZ';
  const lookup = (name) => world.vars[name];
  const asJoiner = (id) => world.joiners[id];
  const present = (st, code) => {
    const j = asJoiner(st.joiner);
    const real = st.invitation ? lookup(st.invitation).code : undefined;
    const sent = code === 'right' ? real : code === 'wrong' ? wrongCode : code === 'lower' ? real.toLowerCase().replace(/-/g, ' ') : code === 'none' ? undefined : code;
    const opt = st.opt ? Object.fromEntries(Object.entries(st.opt).map(([k, v]) => [k, v && typeof v === 'object' && 'pub' in v ? pub(v.pub) : v])) : undefined;
    return j.present({ code: sent, opt });
  };
  const invariants = (label) => {
    for (const p of Object.values(world.peers)) {
      if (p.fed) {
        const text = JSON.stringify(p.fed.log);
        for (const code of issued) if (text.includes(code)) errors.push(`${label}: the pairing code ${code.slice(0, 4)}... is in the log of ${p.id}`);
        if (text.includes('secret_label')) errors.push(`${label}: a sealed root key is in the log of ${p.id}`);
      }
      for (const e of p.doc?.endpoints ?? []) if (e.kind === 'proxy' && !p.doc.endpoints.some((o) => o.kind === 'local' && o.instance_id === e.instance_id)) errors.push(`${label}: the catalogue of ${p.id} lists a Proxy for an instance that is not a Local Backend`);
      if (p.wiped && (p.fed.log.length || p.rootLabel !== null || p.doc !== null || p.auth !== null)) errors.push(`${label}: ${p.id} is wiped and still holds data`);
      if (p.doc && p.auth) {
        const set = JSON.parse(p.auth.authority_set);
        const listed = [...new Set(p.doc.endpoints.filter((e) => e.kind !== 'proxy').map((e) => world.managerIdOf(e.instance_key)))].sort();
        if (!verifyDomain(p.doc.root_key, DOMAINS.authset, p.auth.authority_set, p.auth.authority_set_sig)) errors.push(`${label}: the authority set ${p.id} holds is not signed by the root its catalogue names`);
        if (JSON.stringify(set.members.map((m) => m.instance_id).sort()) !== JSON.stringify(listed)) errors.push(`${label}: the authority set ${p.id} holds does not list exactly the full instances of its catalogue`);
        if (set.deployment_id !== fwDeploymentId(p.doc.deployment_id) || set.authority_epoch !== p.auth.authority_epoch) errors.push(`${label}: the authority set ${p.id} holds names another Deployment or epoch`);
      }
    }
  };
  c.steps.forEach((st, i) => {
    let r;
    switch (st.do) {
      case 'advance': world.advance(st.seconds); r = {}; break;
      case 'cut': world.fed.cut(st.a, st.b); r = {}; break;
      case 'heal': world.fed.heal(st.a, st.b); r = {}; break;
      case 'down': world.fed.downSet.add(st.peer); r = {}; break;
      case 'up': world.fed.downSet.delete(st.peer); r = {}; break;
      case 'sync': r = world.sync(); break;
      case 'joiner': world.joiners[st.id] = new Joiner(world, { id: st.id, kind: st.kind ?? 'local' }); r = {}; break;
      case 'forge': peer(st.peer).forged = world.forge(st.kind, peer(st.base ?? st.peer).doc); r = {}; break;
      case 'unforge': peer(st.peer).forged = null; r = {}; break;
      case 'invite': {
        const x = peer(st.peer).createInvitation({ admin: st.admin, kind: st.kind, ttl: st.ttl, signer: st.signer });
        if (x.pairing_code) { issued.add(x.pairing_code); world.vars[st.as] = { invitation: x.invitation, code: x.pairing_code }; }
        const { pairing_code, ...rest } = x;
        r = { ...rest, ...(pairing_code ? { code_shown: true, code_format_ok: CODE_PATTERN.test(pairing_code), code_digits: pairing_code.replace(/-/g, '').length, expires_in_s: x.invitation.expires_at - world.now } : {}) };
        break;
      }
      case 'list_invites': r = peer(st.peer).listInvitations(st.admin); if (r.invitations) r = { ...r, count: r.invitations.length, first: r.invitations[0] }; break;
      case 'cancel_invite': r = peer(st.peer).cancelInvitation(lookup(st.invitation).invitation.code_id, st.admin); break;
      case 'hello': {
        const inv = lookup(st.invitation).invitation;
        const j = asJoiner(st.joiner);
        r = { ...j.hello({ ...inv, ...(st.set ?? {}) }, st.to, { unchecked: st.unchecked === true, source: st.source }), code_sent_to: [...j.codeSentTo] };
        break;
      }
      case 'present': { const j = asJoiner(st.joiner); const x = present(st, st.code ?? 'right'); const { fingerprint: shown, ...rest } = x; r = { ...rest, ...(shown ? { fingerprint_shown: true, fingerprint_format_ok: FINGERPRINT_PATTERN.test(shown), fingerprint_is_of_presenter_key: shown === j.fingerprint() } : {}), code_sent_to: [...j.codeSentTo] }; break; }
      case 'approve': { const p = peer(st.peer); const rec = [...p.pending.values()].find((x) => x.instance_id === st.joiner); const fp = st.fingerprint === undefined ? asJoiner(st.joiner)?.fingerprint() : st.fingerprint === 'none' ? undefined : st.fingerprint.startsWith('of:') ? asJoiner(st.fingerprint.slice(3)).fingerprint() : st.fingerprint; r = p.approve(rec?.join_id ?? 'none', st.admin, { signer: st.signer, fingerprint: fp }); break; }
      case 'reject': { const p = peer(st.peer); const rec = [...p.pending.values()].find((x) => x.instance_id === st.joiner); r = p.reject(rec?.join_id ?? 'none', st.admin); break; }
      case 'complete': r = asJoiner(st.joiner).complete(st.approver); break;
      case 'pull': { const p = peer(st.peer); r = { ...p.pull(st.from), serving: p.serving }; delete r.outcomes; delete r.codes; break; }
      case 'refresh': r = peer(st.peer).refreshCatalogue(st.from); break;
      case 'deliver_root': { const to = peer(st.to); const report = to.fed ? to.vectorReport() : undefined; if (st.after_s) world.advance(st.after_s); r = peer(st.from).deliverRoot(st.to, st.report === 'forged' ? { ...report, vector: { ...report.vector, 'peer-a': 999 } } : report); r = { ...r, holds_root: to.rootLabel !== null, can_sign: to.canSign() }; break; }
      case 'register_proxy': r = peer(st.peer).registerProxy({ admin: st.admin, instance: st.instance, host: st.host }); break;
      case 'remove_proxy': r = peer(st.peer).removeProxy({ admin: st.admin, host: st.host }); break;
      case 'rotate': r = peer(st.peer).rotateRoot(); break;
      case 'retire': r = peer(st.peer).retire(st.target, st.confirmation); break;
      case 'finish': r = peer(st.peer).fed.finishRetirement(st.target); break;
      case 'wipe': { const p = peer(st.peer); const w = p.wipe(); if (w.report) world.vars[`report-${st.peer}`] = w.report; r = { ...w, has_report: Boolean(w.report), report: undefined, log_length: p.fed.log.length, holds_root: p.rootLabel !== null }; break; }
      case 'remove': {
        const rep = st.report === 'none' ? undefined : st.report === 'forged' ? { ...lookup(`report-${st.target}`), final_seq: 999 } : lookup(`report-${st.target}`);
        r = peer(st.peer).removeFromCatalogue(st.target, { report: rep, owner: st.owner });
        break;
      }
      case 'emit': r = peer(st.peer).emit({ kind: st.kind, entity: st.entity, data: st.data }); break;
      case 'registry': r = { state: peer(st.peer).fed.registryState(st.target) ?? null }; break;
      case 'state': { const e = peer(st.peer).fed.entry(st.kind, st.entity); r = e ? { found: true, deleted: e.deleted, ...(e.deleted ? {} : { value: e.event.data }) } : { found: false }; break; }
      case 'agree': { const d = new Set(st.peers.map((p) => peer(p).fed.digest())); r = { equal: d.size === 1, distinct: d.size }; break; }
      case 'catalogue': {
        const p = peer(st.peer);
        const d = p.doc;
        r = d ? {
          version: d.version, profile: profileOf(d), same_deployment: d.deployment_id === world.depId, id_from_genesis: deploymentIdOf(d.genesis_key) === d.deployment_id, root_chain_length: d.root_chain.length,
          instances: [...new Set(d.endpoints.filter((e) => e.kind !== 'proxy').map((e) => e.instance_id))].sort(), endpoints: d.endpoints.length, revoked: [...d.revoked_instances].sort(), can_sign: p.canSign(), holds_root: p.rootLabel !== null, expires_in_s: d.expires_at - world.now,
        } : { held: false };
        break;
      }
      case 'holds': r = { holds: peer(st.peer).fed.index.has(st.id) }; break;
      case 'owner': r = { holds_recovery_key: world.owner.recovery_key !== null, any_peer_holds_genesis_key: Object.values(world.peers).some((p) => p.rootLabel === world.genesisLabel), backups: Object.keys(world.owner.backups).sort(), peers: Object.keys(world.peers).sort() }; break;
      case 'session': { const t = peer(st.peer).issueSession(st.user); world.vars[st.as] = t; r = { issued: true }; break; }
      case 'check_session': r = peer(st.peer).checkSession(lookup(st.session)); break;
      case 'grant': { world.vars[st.as] = peer(st.from).signGrant(st.to, st.user); r = { issued: true }; break; }
      case 'accept_grant': r = peer(st.peer).acceptGrant(lookup(st.grant)); break;
      case 'sign_in': r = peer(st.peer).signIn(st.user); break;
      case 'choose': r = chooseCatalogue(st.candidates.map((id) => ({ id, doc: peer(id).forged?.doc ?? peer(id).doc })), { deployment_id: world.depId, now: world.now }); break;
      case 'plan': { const m = MOVES[`${st.from}>${st.to}`]; r = m ? { found: true, join: m.join, proxy: m.proxy, retire: m.retire } : { found: false }; break; }
      case 'package': {
        const p = peer(st.peer);
        const pkg = makePackage({ doc: p.doc, passphrase: st.passphrase, id: st.as, now: world.now, endpoints: p.doc.endpoints.filter((e) => FULL_KINDS.includes(e.kind)).slice(0, 2).map((e) => e.origin) });
        world.vars[st.as] = { package: pkg };
        r = { sealed: pkg.sealed, rendezvous: pkg.body.rendezvous.length, has_secret_field: /private|secret|password|seed|root_label|ik:/.test(JSON.stringify(pkg.body)) };
        break;
      }
      case 'tamper_package': lookup(st.package).package.body[st.field] = st.value; r = {}; break;
      case 'open_package': {
        const o = openPackage(lookup(st.package).package, st.passphrase, world.now);
        if (o.status === 200) world.vars[st.as] = { invitation: invitationFromPackage(o.package) };
        r = o.status === 200 ? { status: 200, deployment_id_matches: o.package.deployment_id === world.depId, via: 'package' } : o;
        break;
      }
      case 'backup': {
        r = world.backup(st.peer, st.as);
        const b = world.owner.backups[st.as];
        if (r.status === 200) r = { ...r, sealed_root_opens_with_recovery_key: openRoot(b.sealed_root, 'G') === peer(st.peer).rootLabel, sealed_root_opens_with_another_key: openRoot(b.sealed_root, 'G-other') !== null, root_in_the_clear: JSON.stringify(b).includes(`"${peer(st.peer).rootLabel}"`) };
        break;
      }
      case 'forge_backup': {
        const b = clone(world.owner.backups[st.from]);
        if (st.reseal) b.sealed_root = world.sealRootTo(pub(st.reseal), world.rootLabelFor(b.catalogue), b.device_authority.authority_epoch);
        if (st.set || st.reseal) { Object.assign(b, st.set ?? {}); if (!st.tamper) { const { digest, sealed_with: sw, ...body } = b; void digest; void sw; b.digest = sha(canon(body)); } }
        world.owner.backups[st.as] = b;
        r = {};
        break;
      }
      case 'device': world.devices[st.id] = new Device(st.id); r = {}; break;
      case 'factory_reset': world.devices[st.device].factoryReset(); r = {}; break;
      case 'grind': { const k = pub(`ik:${st.joiner}`); world.grind.set(k, managerIdOf(pub(`ik:${st.like}`)).slice(0, 12) + managerIdOf(k).slice(12)); r = {}; break; }
      case 'provision': r = peer(st.peer).provisionDevice(world.devices[st.device]); break;
      case 'update_device': r = peer(st.peer).updateDevice(world.devices[st.device]); break;
      case 'authority': r = peer(st.peer).authorityView(); break;
      case 'device_state': {
        const d = world.devices[st.device];
        const rec = d.record;
        r = rec ? { enrolled: true, epoch: rec.epoch, revision: rec.revision, members: rec.members.map((m) => world.nameOfManager(m.instance_id)).sort(), revoked_count: rec.revoked.length, ...(st.peer ? { dak_is_root_of_peer: rec.dak === hexOf(peer(st.peer).doc.root_key) } : {}) } : { enrolled: false };
        break;
      }
      case 'device_command': r = { result: world.devices[st.device].check(world.managerIdOf(pub(`ik:${st.from}`))) }; break;
      case 'recover': {
        r = world.recover({ host: st.host, kind: st.kind, deployment_id: st.deployment === 'foreign' ? deploymentIdOf(pub('G-other')) : st.deployment === 'none' ? undefined : world.depId, key: st.key === undefined ? 'G' : st.key, backup: st.backup, holder: st.holder, passphrase: st.passphrase === undefined ? 'owner-passphrase' : st.passphrase === 'none' ? undefined : st.passphrase, known: st.known, floor: st.floor });
        if (r.status === 200) {
          const h = peer(st.host);
          const bk = st.backup ? world.owner.backups[st.backup] : null;
          const oldRoot = bk ? openRoot(bk.sealed_root, 'G') : null;
          r = { ...r, serving: h.serving, authz_age_s: h.fed.authzAge(), marker_ok: h.doc.recovery !== undefined && recoveryMarkerOk(h.doc), recovery_at: h.doc.recovery.at, holds_old_root: oldRoot !== null && h.rootLabel === oldRoot };
        }
        break;
      }
      default: errors.push(`${at(i, st)}: unknown step`); return;
    }
    if (!st.expect) {
      if (!ACTION_ONLY.has(st.do)) errors.push(`${at(i, st)}: a step that asserts nothing`);
    } else if (!subset(st.expect, r)) errors.push(`${at(i, st)}: expected ${JSON.stringify(st.expect)}, got ${JSON.stringify(r)}`);
    invariants(at(i, st));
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

export function validateJoinRecovery(dir = 'join-recovery/v1') {
  let checked = 0;
  let failures = 0;
  const fail = (m) => { failures++; console.error('FAIL', `join-recovery/v1: ${m}`); };
  const ok = (m) => { checked++; console.log('ok  ', `join-recovery/v1/${m}`); };
  const readJson = (p) => JSON.parse(readFileSync(join(dir, p), 'utf8'));
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);

  const profile = readJson('profile.json');
  if (!ajv.compile(readJson('profile.schema.json'))(profile)) { fail('profile.json does not match profile.schema.json'); return { checked, failures, cases: 0 }; }
  ok('profile.json');
  if (profile.version !== CONTRACT_VERSION) fail(`profile.json version ${profile.version} is not the reference's ${CONTRACT_VERSION}`);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  if (!same(profile.parameters, PARAMS)) fail('profile.json parameters differ from the reference');
  if (!same(profile.refusals, REFUSALS)) fail('profile.json refusals differ from the reference');
  if (profile.code.alphabet !== CODE_ALPHABET) fail('profile.json code alphabet differs from the reference');
  if (profile.code.pattern !== CODE_PATTERN.source) fail('profile.json code pattern differs from the reference');
  if (!same(profile.instance_kinds, FULL_KINDS)) fail('profile.json instance kinds differ from the reference');
  if (!same(profile.actions, ACTIONS)) fail('profile.json actions differ from the reference');
  if (!same(profile.moves.map((m) => [m.from_to, m.join, m.proxy, m.retire, m.note]), Object.entries(MOVES).map(([k, m]) => [k.replace('>', ' to '), m.join, m.proxy, m.retire, m.note]))) fail('profile.json moves differ from the reference');
  for (const [k, v] of Object.entries(profile.builds_on)) if (!existsSync(v)) fail(`builds_on.${k}: ${v} is not a contract directory`);
  const ruleIds = new Set();
  for (const r of profile.rules) { if (ruleIds.has(r.id)) fail(`rule id repeats: ${r.id}`); ruleIds.add(r.id); }
  for (const d of profile.decisions) for (const r of d.rules) if (!ruleIds.has(r)) fail(`decision ${d.id} cites a rule that does not exist: ${r}`);
  for (const d of profile.open_choices) {
    if (!d.options.includes(d.recommendation)) fail(`open choice ${d.id}: the recommendation is not one of the options`);
    if (!d.drafted_as || !d.options.includes(d.drafted_as)) fail(`open choice ${d.id}: the contract is not drafted to one of the options`);
    if (d.drafted_as !== d.options[0]) fail(`open choice ${d.id}: the contract is not drafted to the most conservative option, which is listed first`);
    for (const r of d.rules) if (!ruleIds.has(r)) fail(`open choice ${d.id} cites a rule that does not exist: ${r}`);
  }
  for (const d of profile.decided) for (const r of d.rules) if (!ruleIds.has(r)) fail(`decided ${d.id} cites a rule that does not exist: ${r}`);

  // Schemas, golden documents and documents each schema must refuse.
  const ex = readJson('fixtures/examples.json');
  for (const f of ['endpoint-discovery/v1/schemas/catalogue.schema.json', 'federation/v1/schemas/event.schema.json']) ajv.addSchema(JSON.parse(readFileSync(f, 'utf8')));
  const loaded = {};
  const compile = (file, def) => {
    if (!loaded[file]) { loaded[file] = readJson(`schemas/${file}`); ajv.addSchema(loaded[file]); }
    return ajv.compile(def ? { $ref: `${loaded[file].$id}#/$defs/${def}` } : loaded[file]);
  };
  const validators = {
    invitation: compile('invitation.schema.json'),
    hello_answer: compile('join.schema.json', 'hello_answer'),
    present: compile('join.schema.json', 'present'),
    pending: compile('join.schema.json', 'pending'),
    approval: compile('join.schema.json', 'approval'),
    approve_request: compile('join.schema.json', 'approve_request'),
    vector_report: compile('join.schema.json', 'vector_report'),
    package: compile('package.schema.json'),
    wipe_report: compile('retirement.schema.json', 'wipe_report'),
    revoke_confirmation: compile('retirement.schema.json', 'revoke_confirmation'),
    authority_set: compile('device-authority.schema.json', 'authority_set'),
    rotation: compile('device-authority.schema.json', 'rotation'),
    device_authority: compile('device-authority.schema.json', 'authority'),
    sealed_root: compile('device-authority.schema.json', 'sealed_root'),
    backup: compile('recovery.schema.json', 'backup'),
    recovery_request: compile('recovery.schema.json', 'recovery_request'),
  };
  for (const [name, doc] of Object.entries(ex.golden)) {
    if (!validators[name]) { fail(`no schema for the golden document ${name}`); continue; }
    if (!validators[name](doc)) fail(`the golden ${name} does not match its schema: ${JSON.stringify(validators[name].errors)}`);
  }
  for (const name of Object.keys(validators)) if (!ex.golden[name]) fail(`no golden ${name}`);
  for (const [name, d] of Object.entries(ex.invalid)) {
    if (!validators[d.schema]) { fail(`invalid ${name} names no schema: ${d.schema}`); continue; }
    if (validators[d.schema](d.doc)) fail(`the ${d.schema} schema must refuse ${name}`);
  }
  ok(`schemas/ and fixtures/examples.json (${Object.keys(ex.golden).length} golden documents, ${Object.keys(ex.invalid).length} documents refused)`);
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
  for (const r of profile.refusals) if (!readme.includes(`\`${r}\``)) fail(`README.md does not state the refusal ${r}`);
  if (!/## Open choices for the owner\n\n/.test(readme)) fail('README.md has no "Open choices for the owner" section');
  for (const d of profile.open_choices) {
    if (!readme.includes(d.question)) fail(`README.md does not state the open choice ${d.id}`);
    for (const o of d.options) if (!readme.includes(o)) fail(`README.md does not list every option of ${d.id}`);
    if (!readme.includes(`\`${d.id}\``)) fail(`README.md does not name the open choice ${d.id}`);
  }
  if (profile.open_choices.length && !/queued for the owner/i.test(readme)) fail('README.md does not say that the open choices are queued for the owner');
  for (const d of profile.decided) { if (!readme.includes(`"${d.answer}"`) || !readme.includes(d.question)) fail(`README.md does not state the decision ${d.id} with its answer`); }
  ok('README.md references every file, rule, decision, open choice and refusal; no unreserved host name, address, issue number, private name or token');

  const caseSchema = ajv.compile(readJson('cases/cases.schema.json'));
  const seen = new Set();
  const cited = new Set();
  const asserted = new Set();
  let caseCount = 0;
  let stepCount = 0;
  for (const f of caseFiles) {
    const doc = readJson(`cases/${f}`);
    const b0 = failures;
    scan(`cases/${f}`, JSON.stringify(doc), fail);
    if (!caseSchema(doc)) { fail(`cases/${f}: ${JSON.stringify(caseSchema.errors)}`); continue; }
    if (doc.contract !== `mecon-join-recovery/${profile.version}`) fail(`cases/${f}: contract ${doc.contract} is not ${profile.version}`);
    for (const c of doc.cases) {
      caseCount++;
      stepCount += c.steps.length;
      if (seen.has(c.id)) fail(`${c.id}: id repeats`);
      seen.add(c.id);
      for (const r of c.rules) { if (!ruleIds.has(r)) fail(`${c.id} cites a rule that does not exist: ${r}`); cited.add(r); }
      let replayed;
      try { replayed = replayCase(c); } catch (err) { replayed = [`${c.id}: the replay crashed: ${err.stack.split('\n').slice(0, 3).join(' | ')}`]; }
      for (const m of replayed) fail(m);
      for (const s of c.steps) for (const x of strings(s.expect ?? {})) if (refusalSet.has(x)) asserted.add(x);
    }
    if (failures === b0) ok(`cases/${f} (${doc.cases.length} cases)`);
  }
  for (const r of ruleIds) if (!cited.has(r)) fail(`no case exercises the rule ${r}`);
  for (const x of REFUSALS) if (!asserted.has(x)) fail(`no case asserts the refusal ${x}`);
  if (caseCount < 25) fail(`only ${caseCount} cases; the contract needs at least 25`);
  ok(`every rule is cited and every refusal is asserted (${caseCount} cases, ${stepCount} steps)`);
  return { checked, failures, cases: caseCount, steps: stepCount };
}

if (process.argv[1]?.endsWith('validate-join-recovery.mjs')) {
  const r = validateJoinRecovery();
  console.log(`${r.checked} checks, ${r.failures} failures`);
  process.exit(r.failures ? 1 : 0);
}
