#!/usr/bin/env node
/**
 * Mutation check for the identity custody validator (validate-identity-custody.mjs): its schema, README, profile and
 * coverage checks, and the replay of the cases against the reference model (the model's own rules are checked by
 * the replay's expectations; here the validator's checks are broken). A check that no test catches when broken proves
 * nothing, so each check of the validator is broken once and a test in identity-custody-check.test.mjs must fail.
 * Checks with no mutant, because every change to them is equivalent: the case schema fixes the step names, the carrier names and the
 * peer names, so the validator's own refusal of an unknown step or carrier cannot be reached; a missing KEK refusal in the export table is
 * also caught by the refusal sets (the order check differs only when seal_failed is the first refusal); the Rules heading is matched whole
 * and no README can tell that from a prefix match; the audit entries are checked after every step and once more at the end, so dropping
 * the check after a step finds the same entries; the carried export is the parsed bytes the carrier handed on, equal to the one it took.
 * Run from contracts/:   node scripts/mutation-identity-custody.mjs
 *
 * It runs the unmutated tests first as a control and aborts if they fail. Each mutant then breaks one check in the
 * source (the pattern must occur exactly once), in a private copy of this directory, and runs
 * `node --test identity-custody-check.test.mjs`. A mutant counts as killed only when the run names at least one failing
 * test; a crash, a syntax error or a timeout is "inconclusive", never a kill. Several copies run at once
 * (MUTATION_WORKERS, default 4). Any survivor, inconclusive mutant or failing control makes the exit code non-zero.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoPath, selectChanged } from './lib/select-changed.mjs';
import { makeTestRunner } from './lib/run-tests.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const V = 'validate-identity-custody.mjs';

/** @type {Array<{id:string, description:string, file:string, edits:Array<[string,string]>}>} */
const v = (id, description, from, to) => ({ id, description, file: V, edits: [[from, to]] });
/** A check of the validator that is switched off: the condition `cond` becomes `false`. */
const off = (id, description, cond) => v(id, description, cond, 'false');

const MUTANTS = [
  // the schemas and the examples
  off('s1', 'a schema may define a property with a secret\'s name', 'isSecretName(name)'),
  off('s2', 'a golden document may carry a key with a secret\'s name', 'isSecretName(key)'),
  off('s3', 'a golden document that fails its schema is accepted', '!v(doc)) errors.push(`identity-custody golden ${name}: ${ajv'),
  off('s4', 'a golden document with no schema is accepted', '!v) { errors.push(`identity-custody golden'),
  off('s5', 'a schema with no golden document is accepted', '!Object.keys(examples.golden ?? {}).some((n) => GOLDEN_SCHEMA(n) === kind)'),
  off('s6', 'an invalid example with no reason is accepted', '!x.why'),
  off('s7', 'an invalid example that its schema accepts is accepted', 'v(x.doc)) errors.push(`identity-custody invalid'),
  off('s8', 'an invalid example with no schema is accepted', '!v) { errors.push(`identity-custody invalid'),
  v('s9', 'an audit golden document is read against the custody schema', "name.startsWith('audit_') ? 'audit' : name.startsWith('custody_')", "name.startsWith('audit_') ? 'custody' : name.startsWith('custody_')"),
  // the README: refusal order, rules, refusal codes
  off('r1', 'the KEK check may come anywhere in the export refusals', 'ku < 0 || sf !== ku + 1'),
  v('r2', 'the KEK check may come before the last refusal that needs no private material', 'sf !== ku + 1', 'sf < ku + 1'),
  off('r4', 'key_mismatch and custody_exists may come before the seal is opened', 'exportOrder.indexOf(late) < sf'),
  v('r5', 'a rule defined twice is accepted', 'if (seen.has(id)) errors.push', 'if (false) errors.push'),
  v('r6', 'a rule cited and not defined is accepted', 'if (!seen.has(id)) errors.push', 'if (false) errors.push'),
  v('r7', 'a rule defined and never cited is accepted', 'if (!cited.has(id)) errors.push', 'if (false) errors.push'),
  v('r8', 'a refusal of the README that is not in the schema is accepted', 'if (!schemaCodes.has(c)) errors.push', 'if (false) errors.push'),
  v('r9', 'a refusal of the schema that is not in the README is accepted', 'if (!codes.has(c)) errors.push', 'if (false) errors.push'),
  v('r11', 'the rules cited outside the Rules list include the list', 'const outside = text.slice(0, rulesAt) + text.slice(rulesEnd);', 'const outside = text;'),
  v('r12', 'the export refusal table runs on into the use refusals', "refBlock.slice(0, refBlock.indexOf('A use of a copy'))", 'refBlock'),
  v('r13', 'a refusal named in a sentence is not read', "for (const m of refBlock.matchAll(/with `([a-z_]+)`/g)) codes.add(m[1]);", ''),
  // the profile
  off('p1', 'a profile that fails its schema is accepted', '!vProfile(profile)'),
  v('p2', 'the profile is not compared with the model', 'for (const p of profileProblems(profile, model)) errors.push', 'for (const p of []) errors.push'),
  off('p3', 'the profile\'s export refusals need not be the README\'s order', "JSON.stringify(profile.export_refusals) !== JSON.stringify(exportOrder)"),
  off('p4', 'the profile\'s use refusals need not be the README\'s', "JSON.stringify([...(profile.use_refusals ?? [])].sort()) !== JSON.stringify(useCodes.sort())"),
  off('p5', 'the profile\'s states need not be the schema\'s', 'JSON.stringify(profile.states) !== JSON.stringify(docs.custody.$defs.state.enum)'),
  off('p6', 'a contract the profile builds on need not exist', '!existsSync(join(dir, \'..\', \'..\', v))'),
  v('p7', 'the use refusals leave out the KEK refusal', "!exportOrder.includes(c) || c === 'custody_unavailable'", '!exportOrder.includes(c)'),
  v('p8', 'the profile\'s contract and version are not compared', "same('contract', `${profile.contract}/${profile.version}`, model.CONTRACT);", ''),
  v('p9', 'the profile\'s suite is not compared', "same('suite', profile.suite, model.SUITE);", ''),
  v('p10', 'the profile\'s states are not compared with the model', "same('states', profile.states, model.STATES);", ''),
  v('p11', 'the profile\'s uses are not compared', "same('uses', profile.uses, model.USES);", ''),
  v('p12', 'the profile\'s ends are not compared', "same('ended_by', profile.ended_by, model.ENDED_BY);", ''),
  v('p13', 'the profile\'s export refusals are not compared with the model', "same('export_refusals', profile.export_refusals, model.EXPORT_REFUSALS);", ''),
  v('p14', 'the profile\'s use refusals are not compared with the model', "same('use_refusals', profile.use_refusals, model.USE_REFUSALS);", ''),
  // the case files
  off('c1', 'a case file that fails the case schema is accepted', '!vCases(doc)) { errors.push'),
  v('c2', 'a case file that fails the case schema is replayed anyway', 'ajv.errorsText(vCases.errors)}`); continue; }', 'ajv.errorsText(vCases.errors)}`); }'),
  off('c3', 'a repeated case id is accepted', 'ids.has(c.id)'),
  v('c4', 'case ids are not remembered', '      ids.add(c.id);\n', ''),
  off('c5', 'no case file is accepted', '!cases.length'),
  v('c6', 'the rules the cases cite are not counted', '      c.rules.forEach((r) => citedByCases.add(r));\n', ''),
  v('c7', 'the replay finds nothing', 'for (const e of replayCase(c, ctx)) errors.push', 'for (const e of []) errors.push'),
  v('c8', 'the case files are read in an unstable order', ".filter((f) => f.endsWith('.json') && f !== 'cases.schema.json')", ".filter((f) => f.endsWith('.json'))"),
  // the replay
  { id: 'x20', description: 'the export schema pins the ciphertext to exactly 80 bytes again, so a seal of a 63-byte plaintext is malformed (Issue #200)', file: 'identity-custody/v1/schemas/export.schema.json', edits: [['{22,171}', '{107}']] },
  v('x21', 'a delivered export that fails the export schema is replayed anyway', "if (st.expect?.refused !== 'malformed' && !check.export(x))", 'if (false)'),
  v('x1', 'a step that fails an expect is accepted', 'if (!subset(want, got)) errors.push', 'if (false) errors.push'),
  v('x2', 'an expect needs only the first member to match', 'Object.entries(want).every(([k, v]) => subset(v, have[k]))', 'Object.entries(want).some(([k, v]) => subset(v, have[k]))'),
  v('x3', 'an expected list may be shorter than the answer\'s', 'Array.isArray(have) && want.length === have.length &&', 'Array.isArray(have) &&'),
  v('x4', 'an expected list is matched in any one place', 'want.every((w, i) => subset(w, have[i]))', 'want.every((w) => have.some((h) => subset(w, h)))'),
  v('x5', 'an expected value of another type is accepted', 'return Object.is(want, have) || want === have;', 'return true;'),
  v('x6', 'an expected object may meet a value that is none', 'return have !== null && typeof have === \'object\' && Object.entries', 'return Object.entries'),
  v('x7', 'a step that asserts nothing is accepted', "else if (!ACTIONS.has(st.do) && st.do !== 'audit') errors.push", "else if (false) errors.push"),
  v('x8', 'a read step counts as an action', "export const ACTIONS = new Set(['export', 'sync', 'cut', 'heal', 'tick', 'join', 'retire', 'revoke_device', 'age_out']);", "export const ACTIONS = new Set(['export', 'sync', 'cut', 'heal', 'tick', 'join', 'retire', 'revoke_device', 'age_out', 'status']);"),
  v('x9', 'an audit read that asserts nothing is accepted', "if (!st.includes && !st.expect) errors.push", 'if (false) errors.push'),
  v('x10', 'an audit entry a case wants and the peer lacks is accepted', 'if (!entries.some((e) => subset(deep(want), e))) errors.push', 'if (false) errors.push'),
  v('x12', 'a step naming a peer that is not in the world is accepted', "if (st.peer && !makesPeer && !peer) { errors.push(`${where}: peer ${st.peer} is not in the world`); stopped = true; return; }", ''),
  v('x13', 'a variable used before it is stored is read as nothing', "if (!(name in vars)) throw new Error(`variable ${name} is not defined before use`);", ''),
  v('x14', 'a step\'s answer is not stored under its name', '    if (st.as) vars[st.as] = got;\n', ''),
  v('x15', 'a member of a stored answer is read as the whole', 'return field ? vars[name]?.[field] : vars[name];', 'return vars[name];'),
  v('x16', 'a variable nested in an object is not read', 'Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)]))', 'v'),
  v('x17', 'a variable inside a list is not read', 'Array.isArray(v) ? v.map(deep)', 'Array.isArray(v) ? v'),
  v('x18', 'a case goes on after an exception', '      errors.push(`${where}: ${e.message}`); // the case stops here: later steps would run on what this one never made\n      stopped = true;', '      errors.push(`${where}: ${e.message}`);'),
  v('x19', 'a case goes on after a step it could not run', "    if (stopped) return;\n    meetPeers();", '    meetPeers();'),
  // the checks after every step
  v('k1', 'private key material may be visible', 'if (shown.includes(model.PRIVATE_MARK)) errors.push', 'if (false) errors.push'),
  v('k2', 'a nonce or sealed value may be visible', 'for (const s of secrets) if (s && shown.includes(s)) errors.push', 'for (const s of []) if (s && shown.includes(s)) errors.push'),
  v('k3', 'a nonce is not kept as a secret', '          secrets.add(got.nonce); secrets.add(got.sealed_key?.ciphertext); secrets.add(got.sealed_key?.enc);', '          secrets.add(got.sealed_key?.ciphertext); secrets.add(got.sealed_key?.enc);'),
  v('k4', 'a sealed ciphertext is not kept as a secret', 'secrets.add(got.sealed_key?.ciphertext); ', ''),
  v('k5', 'an encapsulated key is not kept as a secret', ' secrets.add(got.sealed_key?.enc);', ''),
  v('k6', 'the answer of an export is searched for private material', "visible(world, st.do === 'export' ? null : got)", 'visible(world, null)'),
  v('k7', 'the peers\' logs are not searched', 'log: p.log, ', ''),
  v('k8', 'the peers\' audit entries are not searched', 'audit: p.audit, records', 'records'),
  v('k9', 'the peers\' records are not searched', 'records: [...p.records.values()], ', ''),
  v('k10', 'the peers\' use counts are not searched', 'uses: [...p.uses], ', ''),
  v('k11', 'the peers\' status views are not searched', 'status: Object.keys(world.devices).map((d) => p.status(d)) }));', 'status: [] }));'),
  v('k12', 'the backups are not searched', 'return JSON.stringify({ got, peers, backups: [...world.backups.values()] });', 'return JSON.stringify({ got, peers });'),
  v('k13', 'the answer of a step is not searched', 'return JSON.stringify({ got, peers,', 'return JSON.stringify({ got: null, peers,'),
  v('k14', 'an audit entry that fails the audit schema is accepted', 'if (!check.audit(e)) errors.push', 'if (false) errors.push'),
  v('k16', 'the audit entries of a case stopped by an error are not checked', '  noteAudit(); // a case stopped by an error still has its audit entries checked\n', ''),
  v('k17', 'the audit entries of a peer a cold recovery replaced are not checked', 'for (const p of knownPeers) for (const e of p.audit)', 'for (const p of Object.values(world.peers)) for (const e of p.audit)'),
  v('k19', 'an audit entry is checked again on every step', 'if (checkedAudit.has(e)) continue;\n      checkedAudit.add(e);', 'checkedAudit.add(e);'),
  v('k20', 'the ends of custody are not counted', "if (e.kind === 'custody_ended') seen.endedBy.add(e.ended_by);", ''),
  v('k21', 'a status view that fails its schema is accepted', 'if (!check.status(got)) errors.push', 'if (false) errors.push'),
  v('k22', 'a refused status view is checked against the schema', 'if (got && !got.refused) {', 'if (got) {'),
  v('k23', 'the states a status view shows are not counted', '            seen.states.add(got.state);\n', ''),
  v('k24', 'an export refused after the seal was opened is accepted', 'at < model.EXPORT_REFUSALS.indexOf(\'seal_failed\') && peer.opened !== opened) errors.push', 'false) errors.push'),
  v('k25', 'a refusal that comes at the seal is judged as one before it', "at < model.EXPORT_REFUSALS.indexOf('seal_failed')", "at <= model.EXPORT_REFUSALS.indexOf('seal_failed')"),
  v('k26', 'an unrefused answer is judged as a refusal', 'at >= 0 && at <', 'at >= -1 && at <'),
  v('k27', 'the export refusals a case reaches are not counted', '          if (got.refused) seen.exportRefusals.add(got.refused);\n', ''),
  v('k28', 'the use refusals a case reaches are not counted', "case 'use': got = peer.use({ device: st.device, use: st.use, forUser: st.user }); if (got.refused) seen.useRefusals.add(got.refused); break;", "case 'use': got = peer.use({ device: st.device, use: st.use, forUser: st.user }); break;"),
  v('k29', 'the refusals of a transmit are not counted', "case 'transmit': got = peer.transmit(val(st.attempt)); if (got.refused) seen.useRefusals.add(got.refused); break;", "case 'transmit': got = peer.transmit(val(st.attempt)); break;"),
  // carriers
  v('t1', 'a carrier that can open an export is accepted', 'if (world.opensWith(x.sealed_key, `carrier:${st.via}`)) errors.push', 'if (false) errors.push'),
  v('t2', 'a carrier that changes an export is accepted', 'if (out !== bytes) errors.push', 'if (false) errors.push'),
  v('t3', 'a carrier is not made to carry the bytes', 'const out = world.carry(st.via, bytes);', 'const out = bytes;'),
  v('t6', 'the carriers a case uses are not counted', '            seen.carriers.add(st.via);\n', ''),
  v('t7', 'a carrier the contract names need not be carried', "export const CARRIERS = ['broker', 'connector', 'reader', 'proxy'];", "export const CARRIERS = ['broker', 'connector', 'reader'];"),
  // coverage
  v('g1', 'a rule no case cites is accepted', 'for (const r of defined) if (!cited.has(r)) gaps.push', 'for (const r of []) if (!cited.has(r)) gaps.push'),
  v('g2', 'a case may cite a rule the README does not define', 'for (const r of cited) if (!defined.includes(r)) gaps.push', 'for (const r of []) if (!defined.includes(r)) gaps.push'),
  v('g3', 'an export refusal no case reaches is accepted', 'for (const code of model.EXPORT_REFUSALS) if (!seen.exportRefusals.has(code)) gaps.push', 'for (const code of []) if (!seen.exportRefusals.has(code)) gaps.push'),
  v('g4', 'a use refusal no case reaches is accepted', 'for (const code of model.USE_REFUSALS) if (!seen.useRefusals.has(code)) gaps.push', 'for (const code of []) if (!seen.useRefusals.has(code)) gaps.push'),
  v('g5', 'a state no status view shows is accepted', 'for (const s of model.STATES) if (!seen.states.has(s)) gaps.push', 'for (const s of []) if (!seen.states.has(s)) gaps.push'),
  v('g6', 'an end of custody no case reaches is accepted', 'for (const e of [...model.ENDED_BY, ...RECOVERY_ENDS]) if (!seen.endedBy.has(e)) gaps.push', 'for (const e of model.ENDED_BY) if (!seen.endedBy.has(e)) gaps.push'),
  v('g7', 'a recovery end of custody need not be reached', "const RECOVERY_ENDS = ['no_assignment_after_recovery', 'node_key_revoked'];", 'const RECOVERY_ENDS = [];'),
  v('g8', 'a carrier no export is carried by is accepted', 'for (const v of CARRIERS) if (!seen.carriers.has(v)) gaps.push', 'for (const v of []) if (!seen.carriers.has(v)) gaps.push'),
  v('g9', 'the coverage is not counted', 'for (const g of coverageGaps({ seen: ctx.seen, defined, cited: citedByCases, model })) errors.push', 'for (const g of []) errors.push'),
  v('g10', 'the coverage counts rules the README never reached', 'for (const g of coverageGaps({ seen: ctx.seen, defined, cited: citedByCases, model }))', 'for (const g of coverageGaps({ seen: ctx.seen, defined, cited: new Set(defined), model }))'),
];

// On a pull request (MUTATION_BASE set) only the mutants on changed lines run; otherwise every mutant does.
const SELECTED = selectChanged(MUTANTS, {
  fileOf: (m) => repoPath(m.file, ROOT),
  patternsOf: (m) => m.edits.map(([from]) => from),
  always: ['scripts/mutation-identity-custody.mjs', 'identity-custody-check.test.mjs', 'identity-custody-reference.mjs'].map((p) => repoPath(p, ROOT)),
});
if (SELECTED.length === 0) { console.log('no mutants in the changed code; nothing to run'); process.exit(0); }

const WORKERS = Number(process.env.MUTATION_WORKERS ?? 4);

/** Runs the test file in a directory; returns the names of the tests that failed. */
const runTests = makeTestRunner('identity-custody-check.test.mjs');

// Each worker owns a copy of the contracts directory, so the real files are never edited and a killed run leaves nothing behind.
const copies = Array.from({ length: WORKERS }, (_, k) => {
  const dir = mkdtempSync(join(tmpdir(), `mut-ic-${k}-`));
  cpSync(ROOT, dir, { recursive: true, filter: (s) => !s.includes('node_modules') });
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'));
  return dir;
});

// Every pattern must occur exactly once, checked before anything runs.
const bad = [];
for (const m of MUTANTS) {
  let text = readFileSync(join(ROOT, m.file), 'utf8');
  for (const [from, to] of m.edits) {
    const n = text.split(from).length - 1;
    if (n !== 1) bad.push(`${m.id}: pattern occurs ${n} times, not once: ${from.slice(0, 70)}`);
    else text = text.replace(from, () => to);
  }
}
if (bad.length) { console.error(bad.join('\n')); process.exit(2); }
if (process.env.MUTATION_CHECK_ONLY) { console.log(`${MUTANTS.length} mutants, every pattern occurs once`); process.exit(0); }

console.log('control: unmutated tests');
const control = await runTests(ROOT);
if (control.status !== 0 || control.named.length) {
  console.error('control failed; aborting\n', control.out.slice(-2000));
  process.exit(2);
}
console.log('control passed');

let killed = 0;
const survivors = [];
const inconclusive = [];
const lines = new Array(SELECTED.length);
const queue = SELECTED.map((m, k) => [m, k]);
const worker = async (dir) => {
  while (queue.length) {
    const [m, k] = queue.shift();
    const path = join(dir, m.file);
    const backup = readFileSync(join(ROOT, m.file), 'utf8');
    let text = backup;
    for (const [from, to] of m.edits) {
      const n = text.split(from).length - 1;
      if (n !== 1) throw new Error(`${m.id}: pattern occurs ${n} times, not once: ${from.slice(0, 60)}`);
      text = text.replace(from, () => to);
    }
    if (text === backup) throw new Error(`${m.id}: mutation changed nothing`);
    writeFileSync(path, text);
    const r = await runTests.mutant(dir);
    writeFileSync(path, backup);
    let line = `${m.id}: ${m.description}\n`;
    if (r.named.length) { killed++; line += `  killed by: ${r.named.join('; ')}`; }
    else if (r.status === 0) { survivors.push(m.id); line += '  SURVIVED'; }
    else { inconclusive.push(m.id); line += `  inconclusive (exit ${r.status} ${r.signal ?? ''}, no named failing test)`; }
    lines[k] = line;
  }
};
try {
  await Promise.all(copies.map(worker));
} finally {
  for (const d of copies) rmSync(d, { recursive: true, force: true });
}
console.log(lines.join('\n'));
const after = await runTests(ROOT);
console.log(`${killed} of ${SELECTED.length} mutants killed; survivors: ${survivors.join(', ') || 'none'}; inconclusive: ${inconclusive.join(', ') || 'none'}; baseline after: ${after.status === 0 ? 'passes' : 'FAILS'}`);
process.exit(killed === SELECTED.length && after.status === 0 ? 0 : 1);
