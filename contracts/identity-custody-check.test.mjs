// Unit tests for validate-identity-custody.mjs: the shipped contract passes, and each check refuses what it exists to refuse.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { validateIdentityCustody, readmeFacts, subset, coverageGaps, newSeen } from './validate-identity-custody.mjs';
import * as MODEL from './identity-custody-reference.mjs';
import { Peer, CustodyWorld, PRIVATE_MARK } from './identity-custody-reference.mjs';

const DIR = new URL('./identity-custody/v1/', import.meta.url).pathname;
const README = readFileSync(`${DIR}README.md`, 'utf8');
const EXAMPLES = JSON.parse(readFileSync(`${DIR}fixtures/examples.json`, 'utf8'));
const clone = (v) => structuredClone(v);
const run = (over = {}) => {
  const err = console.error;
  console.error = () => {};
  try { return validateIdentityCustody({ readme: README, examples: EXAMPLES, ...over }); } finally { console.error = err; }
};
const fails = (r, re) => assert.ok(r.errors.some((e) => re.test(e)), `expected an error matching ${re}, got ${JSON.stringify(r.errors)}`);

test('the shipped contract passes', () => {
  const r = run();
  assert.equal(r.failures, 0, r.errors.join('\n'));
  assert.ok(r.checked >= 30);
});

test('a golden document that breaks its schema is refused', () => {
  const ex = clone(EXAMPLES);
  delete ex.golden.export.signature;
  fails(run({ examples: ex }), /golden export:/);
});

test('a golden document whose key is a secret name is refused, even where the schema has no say', () => {
  const ex = clone(EXAMPLES);
  ex.golden.sealed_copy.copies[0].sealed_key.private_key = 'x';
  fails(run({ examples: ex }), /golden sealed_copy: the key private_key is a secret's name/);
  const ex2 = clone(EXAMPLES);
  ex2.golden.audit_kek_rotated.seed = 'x';
  fails(run({ examples: ex2 }), /the key seed is a secret's name/);
});

test('an invalid example that its schema accepts is refused', () => {
  const ex = clone(EXAMPLES);
  ex.invalid.push({ schema: 'export', why: 'actually valid', doc: ex.golden.export });
  fails(run({ examples: ex }), /\(actually valid\): accepted by the export schema/);
});

test('an invalid example with no reason or an unknown schema is refused', () => {
  const ex = clone(EXAMPLES);
  ex.invalid.push({ schema: 'export', doc: {} });
  ex.invalid.push({ schema: 'nope', why: 'x', doc: {} });
  const r = run({ examples: ex });
  fails(r, /no reason given/);
  fails(r, /no schema nope/);
});

test('a schema left without a golden document is refused', () => {
  const ex = clone(EXAMPLES);
  for (const k of Object.keys(ex.golden)) if (k.startsWith('audit_')) delete ex.golden[k];
  fails(run({ examples: ex }), /no golden document for the audit schema/);
});

test('a rule cited and not defined, defined and not cited, or defined twice is refused', () => {
  fails(run({ readme: README.replace('(`ic-key-matches`)', '(`ic-key-matches`, `ic-nowhere`)') }), /ic-nowhere is cited and not defined/);
  const uncited = README.replace(/`ic-use-count`\)/g, ')').replace('\n## Rules\n', '\n## Rules\n\n- `ic-lonely`: defined only.\n');
  fails(run({ readme: uncited }), /ic-lonely is defined and never cited/);
  fails(run({ readme: README.replace('\n## Rules\n', '\n## Rules\n\n- `ic-seal`: again.\n') }), /ic-seal is defined twice/);
});

test('a refusal in the README and not the schema, or the reverse, is refused', () => {
  fails(run({ readme: README.replace('| `key_mismatch` |', '| `key_mismatched` |') }), /README's refusal key_mismatched is not in the refusal schema/);
  fails(run({ readme: README.replace('| `key_mismatch` |', '| `key_mismatched` |') }), /refusal schema's key_mismatch is not in the README/);
});

test('the export refusals must check the KEK right before opening the seal', () => {
  const kekRow = "| `custody_unavailable` | This peer has no usable KEK (`ic-kek-missing`). |\n";
  const moved = README.replace(kekRow, '').replace('| `custody_exists` |', `${kekRow}| \`custody_exists\` |`);
  assert.notEqual(moved, README);
  fails(run({ readme: moved }), /custody_unavailable must come right before seal_failed/);
  const kmRow = README.match(/^\| `key_mismatch` \|.*\n/m)[0];
  const early = README.replace(kmRow, '').replace(kekRow, `${kmRow}${kekRow}`);
  const r = run({ readme: early });
  fails(r, /key_mismatch must come after seal_failed/);
  assert.ok(!r.errors.some((e) => /right before seal_failed/.test(e)));
});

test('the README facts are read from the right sections', () => {
  const f = readmeFacts(README);
  assert.ok(f.defined.includes('ic-seal') && f.defined.includes('ic-origin'));
  assert.ok(f.codes.has('malformed') && f.codes.has('not_assigned_user'));
  assert.ok(!f.codes.has('ic-seal'));
});

test('a schema that defines a property federation would refuse as a secret is refused', () => {
  const r = run({ patchSchemas: (docs) => { docs.audit.properties.signing_key = { type: 'string' }; } });
  fails(r, /schema audit: the property signing_key is a secret's name/);
  const r2 = run({ patchSchemas: (docs) => { docs.custody.$defs.record.properties.kekSecret = { type: 'string' }; } });
  fails(r2, /schema custody: the property kekSecret is a secret's name/);
});

test('a seal of a 63-byte plaintext is a schema-valid export that reaches key_mismatch (Issue #200)', () => {
  assert.deepEqual(run().errors, []);
  // the old pin to exactly 80 bytes: exp-16's export no longer fits the schema, and the replay says so
  const r = run({ patchSchemas: (docs) => { docs.export.$defs.sealed.properties.ciphertext.pattern = '^[A-Za-z0-9_-]{107}$'; } });
  fails(r, /case exp-16 .*the export fails the export schema yet is expected to reach key_mismatch/);
});

// ---- part two: the profile and the cases ----

const PROFILE = JSON.parse(readFileSync(`${DIR}profile.json`, 'utf8'));
const CASES = readdirSync(`${DIR}cases`).filter((f) => f.endsWith('.json') && f !== 'cases.schema.json').sort()
  .map((file) => ({ file, doc: JSON.parse(readFileSync(`${DIR}cases/${file}`, 'utf8')) }));
const cases = () => clone(CASES);
const findCase = (cs, id) => cs.flatMap((f) => f.doc.cases).find((c) => c.id === id);
/** Replaces a method of the reference model for the length of one run: a broken implementation the replay must catch. */
const broken = (cls, name, impl, fn) => {
  const orig = cls.prototype[name];
  cls.prototype[name] = function (...a) { return impl.call(this, orig, ...a); };
  try { return fn(); } finally { cls.prototype[name] = orig; }
};

test('every case is replayed: the shipped cases cover every rule, refusal, state, end and carrier', () => {
  const r = run();
  assert.equal(r.failures, 0, r.errors.join('\n'));
  assert.ok(r.checked >= 80, `checked ${r.checked}`);
});

test('a profile that disagrees with the model, the README or the schemas is refused', () => {
  const p = clone(PROFILE);
  p.export_refusals = [...p.export_refusals].reverse();
  const r = run({ profile: p });
  fails(r, /profile export_refusals .* the reference model has/);
  fails(r, /profile export_refusals .* are not the README's order/);
  const p2 = clone(PROFILE);
  p2.use_refusals = p2.use_refusals.filter((c) => c !== 'send_not_allowed');
  fails(run({ profile: p2 }), /are not the README's use refusals/);
  const p3 = clone(PROFILE);
  p3.suite = 'none';
  fails(run({ profile: p3 }), /profile suite/);
  const p4 = clone(PROFILE);
  p4.user_withdrawal = true;
  fails(run({ profile: p4 }), /identity-custody profile:/);
  const p5 = clone(PROFILE);
  p5.builds_on.federation = 'federation/v9';
  fails(run({ profile: p5 }), /builds_on federation: no contract federation\/v9/);
});

test('a case file that breaks the case schema, names another contract or repeats an id is refused', () => {
  const cs = cases();
  delete cs[0].doc.cases[0].rules;
  fails(run({ cases: cs }), new RegExp(`cases ${cs[0].file}:`));
  const cs2 = cases();
  cs2[0].doc.contract = 'mecon-identity-custody/0.0.1';
  fails(run({ cases: cs2 }), new RegExp(`cases ${cs2[0].file}: data/contract must be equal to constant`));
  const cs3 = cases();
  cs3[1].doc.cases[0].id = cs3[0].doc.cases[0].id;
  fails(run({ cases: cs3 }), /is used twice/);
  fails(run({ cases: [] }), /no case file/);
});

test('an answer that does not meet its expect, or a step that asserts nothing, is refused', () => {
  const cs = cases();
  findCase(cs, 'exp-01').steps[0].expect.state = 'held';
  fails(run({ cases: cs }), /exp-01 step 1 \(assign\): expected/);
  const cs2 = cases();
  delete findCase(cs2, 'exp-01').steps[1].expect;
  fails(run({ cases: cs2 }), /exp-01 step 2 \(status\): a step that asserts nothing/);
});

test('a variable used before a step stores it is refused', () => {
  const cs = cases();
  findCase(cs, 'exp-01').steps[2].job = '$zz.job_id';
  fails(run({ cases: cs }), /exp-01 step 3 \(export\): variable zz is not defined before use/);
});

test('coverage: a rule, a refusal, a state, an end or a carrier no case reaches is refused', () => {
  const r = run({ cases: cases().filter((f) => f.file !== 'kek.json' && f.file !== 'end.json') });
  fails(r, /coverage: the rule .* is cited by no case/);
  fails(r, /coverage: no case ends custody by report_lost/);
  const cs = cases();
  for (const f of cs) for (const c of f.doc.cases) for (const st of c.steps) if (st.via === 'proxy') delete st.via;
  fails(run({ cases: cs }), /coverage: no export is carried by the proxy/);
  const cs2 = cases();
  findCase(cs2, 'exp-01').rules.push('ic-nope');
  fails(run({ cases: cs2 }), /a case cites ic-nope, which the README does not define/);
});

test('a model that shows private key material anywhere anyone can read is refused', () => {
  const r = broken(Peer, 'status', function (orig, ...a) {
    const v = orig.apply(this, a);
    const rec = [...this.records.values()].find((x) => x.device_id === a[0]);
    const priv = rec && this.unwrap(rec.identity_id);
    return v && priv ? { ...v, debug: priv.material } : v;
  }, () => run());
  fails(r, /private key material is visible \(ic-no-other-use\)/);
});

test('a model that logs a nonce or a sealed value is refused', () => {
  const r = broken(Peer, 'acceptExport', function (orig, x) { this.log.push(`got ${x?.nonce}`); return orig.call(this, x); }, () => run());
  fails(r, /a nonce or sealed value is visible outside the events \(ic-audit-no-material\)/);
});

test('a model that writes an audit entry its schema refuses is refused', () => {
  const r = broken(Peer, 'note', function (orig, kind, data) { return orig.call(this, kind, { ...data, extra: 1 }); }, () => run());
  fails(r, /audit entry .* fails the audit schema/);
});

test('a model whose status view breaks its schema is refused', () => {
  const r = broken(Peer, 'status', function (orig, ...a) { const v = orig.apply(this, a); if (v && !v.refused) delete v.kind; return v; }, () => run());
  fails(r, /the status view fails its schema/);
});

test('a model that opens the seal before a refusal that needs no private material is refused', () => {
  const r = broken(Peer, 'acceptExport', function (orig, x) {
    try { if (x?.sealed_key) this.open(x.sealed_key, x.identity_public_key); } catch { /* the seal may not be ours */ }
    return orig.call(this, x);
  }, () => run());
  fails(r, /refused \w+ after opening the seal \(ic-export-accept\)/);
});

test('an audit entry written before a cold recovery replaces the peers is still checked', () => {
  const r = broken(CustodyWorld, 'recover', function (orig, arg) {
    for (const p of Object.values(this.peers)) p.audit.push({ kind: 'custody_ended', at: this.now, instance_id: p.id, actor: 'system', bogus: true });
    return orig.call(this, arg);
  }, () => run());
  fails(r, /rec-\d+: audit entry .*"bogus":true.* fails the audit schema/);
});

test('a carrier that changes an export in transit is refused', () => {
  const r = broken(CustodyWorld, 'carry', function (orig, via, bytes) { return via === 'connector' ? bytes.replace(/"nonce":"./, '"nonce":"~') : orig.call(this, via, bytes); }, () => run());
  fails(r, /the connector changed the export in transit \(ic-carriers-blind\)/);
});

test('a case stops at its first exception', () => {
  const cs = cases();
  const c = findCase(cs, 'exp-01');
  c.steps[2].job = '$zz.job_id';
  const r = run({ cases: cs });
  assert.equal(r.errors.filter((e) => e.includes('case exp-01 ')).length, 1, r.errors.filter((e) => e.includes('exp-01')).join('\n'));
});

test('a carrier that can open an export is refused', () => {
  const r = broken(CustodyWorld, 'opensWith', function (orig, sealed, key) { return key.startsWith('carrier:') || orig.call(this, sealed, key); }, () => run());
  fails(r, /the broker can open the export's seal \(ic-carriers-blind\)/);
});

test('a model that lets the assigned user withdraw, or forgets the KEK order, fails its cases', () => {
  const r = broken(Peer, 'endAssignment', function (orig, arg) { return orig.call(this, { ...arg, by: 'usr_owner' }); }, () => run());
  assert.ok(r.failures > 0);
  const r2 = broken(Peer, 'loseKek', function () { return { custody: 'unavailable', backend: 'running' }; }, () => run());
  assert.ok(r2.failures > 0);
});

// ---- the checks of the validator, each broken by hand (the mutation script needs each of these to fail) ----

const auditStep = (cs) => findCase(cs, 'exp-01').steps.find((s) => s.do === 'audit');

test('the export refusals must keep the KEK check right before the seal, not only before it somewhere', () => {
  const kekRow = "| `custody_unavailable` | This peer has no usable KEK (`ic-kek-missing`). |\n";
  const early = README.replace(kekRow, '').replace('| `malformed` |', `${kekRow}| \`malformed\` |`);
  assert.notEqual(early, README);
  fails(run({ readme: early }), /custody_unavailable must come right before seal_failed/);
});

test('the Rules list is found by its own heading, and refusals named in a sentence are read', () => {
  assert.equal(run({ readme: README.replace('\n## Rules\n', '\n## Rules of thumb\n\nSee `ic-seal`.\n\n## Rules\n') }).failures, 0);
  const f = readmeFacts(README.replace('`custody_unavailable` also refuses a use', 'It also refuses with `odd_code` a use'));
  assert.ok(f.codes.has('odd_code'));
});

test('the profile is compared with the model field by field, and its states with the schema', () => {
  const p = clone(PROFILE);
  p.version = '9.9.9';
  fails(run({ profile: p }), /profile contract is /);
  for (const [field, msg] of [['suite', /profile suite is /], ['uses', /profile uses is /], ['ended_by', /profile ended_by is /], ['states', /profile states is /]]) {
    const q = clone(PROFILE);
    q[field] = Array.isArray(q[field]) ? [...q[field]].reverse() : 'none';
    fails(run({ profile: q }), msg);
  }
  const u = clone(PROFILE);
  u.use_refusals = [...u.use_refusals].reverse();
  fails(run({ profile: u }), /profile use_refusals is /);
  const s = clone(PROFILE);
  s.states = [...s.states].reverse();
  fails(run({ profile: s, model: { ...MODEL, STATES: [...MODEL.STATES].reverse() } }), /profile states are not the custody schema's/);
});

test('an expect is compared member by member, list place by list place, and by type', () => {
  assert.equal(subset({ a: 1 }, { a: 1, b: 2 }), true);
  assert.equal(subset(['a'], ['a', 'b']), false);
  assert.equal(subset([{ a: 1 }], [{ b: 2 }, { a: 1 }]), false);
  assert.equal(subset([{ a: 1 }, { b: 2 }], [{ b: 2 }, { a: 1 }]), false);
  assert.equal(subset(1, '1'), false);
  assert.equal(subset({ a: 1 }, null), false);
  assert.equal(subset({ a: 1, b: 2 }, { a: 1 }), false);
});

test('an audit read that asserts nothing, or wants an entry the peer lacks, is refused', () => {
  const cs = cases();
  delete auditStep(cs).includes;
  delete auditStep(cs).expect;
  fails(run({ cases: cs }), /an audit read that asserts nothing/);
  const cs2 = cases();
  auditStep(cs2).includes[0].job_id = 'job-none';
  fails(run({ cases: cs2 }), /no audit entry matches/);
});

test('a step at a peer that is not in the world is refused', () => {
  const cs2 = cases();
  findCase(cs2, 'exp-01').steps[1].peer = 'peer-z';
  fails(run({ cases: cs2 }), /peer peer-z is not in the world/);
});

test('a variable inside a list is read', () => {
  const cs = cases();
  findCase(cs, 'exp-01').steps[1].expect = { ids: ['$a1.identity_id'] };
  const r = broken(Peer, 'status', function (orig, ...a) { const v = orig.apply(this, a); return v && !v.refused ? { ...v, ids: [v.identity_id] } : v; }, () => run({ cases: cs }));
  assert.ok(!r.errors.some((e) => /exp-01 step 2 \(status\): expected/.test(e)), r.errors.join('\n'));
});

test('a sealed ciphertext or an encapsulated key that a model logs is refused', () => {
  fails(broken(Peer, 'acceptExport', function (orig, x) { this.log.push(`got ${x?.sealed_key?.ciphertext}`); return orig.call(this, x); }, () => run()), /nonce or sealed value is visible/);
  fails(broken(Peer, 'acceptExport', function (orig, x) { this.log.push(`got ${x?.sealed_key?.enc}`); return orig.call(this, x); }, () => run()), /nonce or sealed value is visible/);
});

test('private key material is looked for in every answer and every place anyone can read', () => {
  const leak = /private key material is visible \(ic-no-other-use\)/;
  fails(broken(Peer, 'countsFor', function (orig, ...a) { return { ...orig.apply(this, a), leak: PRIVATE_MARK }; }, () => run()), leak);
  fails(broken(Peer, 'note', function (orig, kind, data) { return orig.call(this, kind, { ...data, debug: PRIVATE_MARK }); }, () => run()), leak);
  fails(broken(Peer, 'assign', function (orig, arg) { const r = orig.call(this, arg); const rec = this.records.get(r.identity_id); if (rec) rec.debug = PRIVATE_MARK; return r; }, () => run()), /exp-01 step 1 \(assign\): private key material is visible/);
  fails(broken(Peer, 'use', function (orig, arg) { this.uses.set(PRIVATE_MARK, 1); return orig.call(this, arg); }, () => run()), leak);
  fails(broken(Peer, 'status', function (orig, ...a) { const v = orig.apply(this, a); return v && new Error().stack.includes('visible') ? { ...v, debug: PRIVATE_MARK } : v; }, () => run()), leak);
  fails(broken(CustodyWorld, 'backup', function (orig, peer, name) { const r = orig.call(this, peer, name); this.backups.get(name).debug = PRIVATE_MARK; return r; }, () => run()), leak);
});

test('an audit entry is checked once, and also when its step raised an exception', () => {
  const r = broken(CustodyWorld, 'recover', function (orig, arg) {
    for (const p of Object.values(this.peers)) p.audit.push({ kind: 'custody_ended', at: this.now, instance_id: p.id, actor: 'system', bogus: true });
    return orig.call(this, arg);
  }, () => run());
  const bogus = r.errors.filter((e) => /"bogus":true/.test(e));
  assert.ok(bogus.length > 0);
  assert.equal(new Set(bogus).size, bogus.length, 'an entry is reported once');
  const r2 = broken(Peer, 'endAssignment', function () { this.note('custody_ended', { ended_by: 'x', bogus: true }); throw new Error('boom'); }, () => run());
  fails(r2, /audit entry .*"bogus":true.* fails the audit schema/);
});

test('a refusal a transmit reaches is counted', () => {
  const file = CASES.find((f) => f.doc.cases.some((c) => c.steps.some((s) => s.do === 'transmit' && s.expect?.refused === 'identity_ended')));
  const c = file.doc.cases.find((x) => x.steps.some((s) => s.do === 'transmit' && s.expect?.refused === 'identity_ended'));
  const r = run({ cases: [{ file: file.file, doc: { ...clone(file.doc), cases: [clone(c)] } }] });
  assert.ok(!r.errors.some((e) => /no case reaches the use refusal identity_ended/.test(e)), r.errors.join('\n'));
});

test('coverage names each refusal, state, end and carrier that no case reaches', () => {
  const full = () => {
    const s = newSeen();
    MODEL.EXPORT_REFUSALS.forEach((x) => s.exportRefusals.add(x));
    MODEL.USE_REFUSALS.forEach((x) => s.useRefusals.add(x));
    MODEL.STATES.forEach((x) => s.states.add(x));
    [...MODEL.ENDED_BY, 'no_assignment_after_recovery', 'node_key_revoked'].forEach((x) => s.endedBy.add(x));
    ['broker', 'connector', 'reader', 'proxy'].forEach((x) => s.carriers.add(x));
    return s;
  };
  const gaps = (seen) => coverageGaps({ seen, defined: ['ic-a'], cited: new Set(['ic-a']), model: MODEL });
  assert.deepEqual(gaps(full()), []);
  const cases = [
    ['exportRefusals', MODEL.EXPORT_REFUSALS[0], /export refusal/], ['useRefusals', MODEL.USE_REFUSALS[0], /use refusal/],
    ['states', MODEL.STATES[0], /the state/], ['endedBy', MODEL.ENDED_BY[0], /ends custody by/],
    ['endedBy', 'no_assignment_after_recovery', /ends custody by no_assignment_after_recovery/], ['endedBy', 'node_key_revoked', /ends custody by node_key_revoked/],
    ['carriers', 'proxy', /carried by the proxy/],
  ];
  for (const [set, value, re] of cases) {
    const s = full();
    s[set].delete(value);
    assert.ok(gaps(s).some((g) => re.test(g)), `${set} ${value}: ${JSON.stringify(gaps(s))}`);
  }
});
