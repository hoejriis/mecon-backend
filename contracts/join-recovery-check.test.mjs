// Tests of the join and recovery contract checks: that the shipped contract passes, that the helpers behave (the code and its
// bounds, the invitation and what it binds, what each side proves, the approval and the catalogue it makes, the first catch-up,
// the root key and its delivery and rotation, the profile of a catalogue, the retirement and removal, backups and cold recovery),
// and that the validator refuses what it must (a vacuous case, an unexercised rule or refusal, a document the schema must refuse,
// an open choice that is not drafted conservatively, a private name). The mutation script (scripts/mutation-join-recovery.mjs)
// breaks the reference and the checks one rule at a time and requires a test here to fail for each.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateJoinRecovery, replayCase } from './validate-join-recovery.mjs';
import {
  JoinWorld, Joiner, JPeer, CONTRACT_VERSION, PARAMS, REFUSALS, CODE_ALPHABET, CODE_PATTERN, INSTANCE_ID_PATTERN, FULL_KINDS, ACTIONS, MOVES, profileOf, buildCatalogue, link, seal, unseal,
  makePackage, openPackage, invitationFromPackage, fingerprintOf, FINGERPRINT_PATTERN, chooseCatalogue, recoveryMarkerOk, pub, sign, verifySig, deploymentIdOf, contractOf,
  Device, DOMAINS, hexOf, fwDeploymentId, managerIdOf, signedBytes, signDomain, verifyDomain, setText, rotationText, rotationOf, sealRoot, openRoot, montgomeryOf,
} from './join-recovery-reference.mjs';
import { checkCatalogue } from './endpoint-discovery-reference.mjs';

const quiet = (fn) => {
  const e = console.error;
  const l = console.log;
  console.error = () => {};
  console.log = () => {};
  try { return fn(); } finally { console.error = e; console.log = l; }
};
/** Runs the validator on an edited copy of the contract directory; returns its failure count and its messages. */
const withCopy = (edit) => {
  const dir = mkdtempSync(join(tmpdir(), 'jr-'));
  const messages = [];
  const e = console.error;
  try {
    cpSync('join-recovery/v1', dir, { recursive: true });
    edit((p) => JSON.parse(readFileSync(join(dir, p), 'utf8')), (p, v) => writeFileSync(join(dir, p), `${JSON.stringify(v)}\n`), dir);
    console.error = (...a) => messages.push(a.join(' '));
    const l = console.log;
    console.log = () => {};
    let r;
    try { r = validateJoinRecovery(dir); } finally { console.log = l; }
    return { failures: r.failures, messages: messages.join('\n') };
  } finally { console.error = e; rmSync(dir, { recursive: true, force: true }); }
};
const refuses = (edit, re, why) => { const r = withCopy(edit); assert.ok(r.failures > 0 && re.test(r.messages), `${why}: ${r.messages}`); };
const doc = (name) => JSON.parse(readFileSync(`join-recovery/v1/cases/${name}.json`, 'utf8'));
const clone = (v) => JSON.parse(JSON.stringify(v));
const ADMIN = 'admin-1';
const two = (extra = {}) => new JoinWorld({ peers: { 'peer-a': { kind: 'cloud' }, 'peer-b': { kind: 'cloud' } }, links: [['peer-a', 'peer-b']], admins: [ADMIN], users: [{ id: 'user-1' }], ...extra });
const one = (extra = {}) => new JoinWorld({ peers: { 'peer-a': { kind: 'cloud' } }, links: [], admins: [ADMIN], users: [{ id: 'user-1' }], ...extra });
/** An invitation at a peer, and a joiner that has verified it: ready to present. */
const ready = (w, at = 'peer-a', id = 'n1', o = {}) => {
  const inv = w.peers[at].createInvitation({ admin: ADMIN, kind: o.kind ?? 'local', signer: o.signer });
  const j = new Joiner(w, { id, kind: o.kind ?? 'local' });
  const h = j.hello(inv.invitation, at);
  return { inv, j, h };
};
const joined = (w, at = 'peer-a', id = 'n1', o = {}) => {
  const { inv, j } = ready(w, at, id, o);
  const p = j.present({ code: inv.pairing_code });
  const rec = [...w.peers[at].pending.values()].find((x) => x.instance_id === id);
  const a = w.peers[at].approve(rec.join_id, ADMIN);
  const c = j.complete(at);
  return { inv, j, p, a, c };
};
const PASS = 'owner-passphrase';
// The administrator reads the fingerprint from the new peer's own screen: the tests do the same unless a test says otherwise.
const approveRaw = JPeer.prototype.approve;
JPeer.prototype.approve = function approveWithFingerprint(joinId, admin, o = {}) {
  return approveRaw.call(this, joinId, admin, 'fingerprint' in o ? o : { ...o, fingerprint: fingerprintOf(this.pending.get(joinId)?.instance_key ?? pub('ik:none')) });
};
const STEP = PARAMS.recovery_version_step;

test('the join and recovery contract validates, with 62 cases', () => {
  const r = quiet(() => validateJoinRecovery());
  assert.equal(r.failures, 0);
  assert.equal(r.cases, 62);
  assert.equal(r.steps, 843);
});

test('the numbers and the tables of the reference are the ones the profile states', () => {
  assert.equal(CONTRACT_VERSION, '1.0.0-draft.2');
  assert.deepEqual(PARAMS, { code_ttl_s: 900, code_attempts: 5, approval_window_s: 3600, challenge_ttl_s: 120, report_ttl_s: 300, package_ttl_s: 86400, catalogue_validity_s: 2592000, max_endpoints: 8, max_chain: 16, max_pending: 5, recovery_version_step: 1048576, hello_per_min: 20, authority_max_members: 8, authority_max_revoked: 16, authority_window: 8 });
  assert.deepEqual(DOMAINS, { authset: 'MECON-AUTHSET-v1', dakrot: 'MECON-DAKROT-v1', devmsg: 'MECON-DEVMSG-v1', rootseal: 'MECON-JR-ROOTSEAL-v1' });
  assert.deepEqual(REFUSALS.slice(-3), ['manager_id_collision', 'device_needs_cable', 'sealed_root_invalid']);
  assert.equal(CODE_ALPHABET.length, 32);
  assert.equal(new Set(CODE_ALPHABET).size, 32);
  for (const c of 'ILOU') assert.equal(CODE_ALPHABET.includes(c), false);
  assert.deepEqual(FULL_KINDS, ['cloud', 'local']);
  assert.deepEqual(ACTIONS, { approve: 'approve_join', create: 'create', recover: 'cold_recovery', revoke: 'revoke_retired_key' });
  assert.equal(new Set(REFUSALS).size, REFUSALS.length);
  assert.equal(contractOf(), 'mecon-join-recovery/1.0.0-draft.2');
  assert.deepEqual(Object.keys(MOVES), ['cloud_only>local_proxy', 'cloud_only>local_only', 'local_proxy>cloud_only', 'local_only>local_proxy', 'local_proxy>many_local_cloud_proxy', 'local_proxy>local_only', 'many_local_cloud_proxy>local_only']);
});

test('a code is twelve characters of the alphabet written four, four and four', () => {
  for (const ok of ['TM26-JP8P-97W1', '0000-0000-0000', 'ZZZZ-ZZZZ-ZZZZ', 'ABCD-EFGH-JKMN']) assert.equal(CODE_PATTERN.test(ok), true, ok);
  for (const bad of ['TM26-JP8P-97W', 'TM26-JP8P-97W1X', 'tm26-jp8p-97w1', 'TM26JP8P97W1', 'TM26-JP8P-97I1', 'TM26-JP8P-97L1', 'TM26-JP8P-97O1', 'TM26-JP8P-97U1', 'TM2-6JP8P-97W1', '']) assert.equal(CODE_PATTERN.test(bad), false, bad);
  const w = one();
  const inv = w.peers['peer-a'].createInvitation({ admin: ADMIN });
  assert.match(inv.pairing_code, CODE_PATTERN);
  const again = w.peers['peer-a'].createInvitation({ admin: ADMIN });
  assert.notEqual(again.pairing_code, inv.pairing_code);
  assert.notEqual(again.invitation.code_id, inv.invitation.code_id);
});

test('instance ids are lowercase letters, digits and hyphens, and never start with a hyphen', () => {
  for (const ok of ['a', 'peer-1', '9', 'a-b-c', 'a'.repeat(60)]) assert.equal(INSTANCE_ID_PATTERN.test(ok), true, ok);
  for (const bad of ['', '-a', 'A', 'a_b', 'a.b', 'a b', 'a'.repeat(61), 'é']) assert.equal(INSTANCE_ID_PATTERN.test(bad), false, bad);
});

test('the profile of a catalogue is read from the kinds it lists', () => {
  const d = (...kinds) => ({ endpoints: kinds.map((kind) => ({ kind })) });
  assert.equal(profileOf(d('cloud')), 'cloud_only');
  assert.equal(profileOf(d('local')), 'local_only');
  assert.equal(profileOf(d('local', 'proxy')), 'local_proxy');
  assert.equal(profileOf(d('local', 'cloud', 'proxy')), 'many_local_cloud_proxy');
  assert.equal(profileOf(d('local', 'local', 'cloud', 'proxy')), 'many_local_cloud_proxy');
  assert.equal(profileOf(d('local', 'local')), 'in_transition');
  assert.equal(profileOf(d('cloud', 'cloud')), 'in_transition');
  assert.equal(profileOf(d('cloud', 'local')), 'in_transition');
  assert.equal(profileOf(d('cloud', 'proxy')), 'in_transition');
  assert.equal(profileOf(d('local', 'proxy', 'proxy')), 'in_transition');
  assert.equal(profileOf(d('local', 'local', 'proxy')), 'in_transition');
  assert.equal(profileOf(d('local', 'cloud')), 'in_transition');
});

test('sealing opens only with the key it was sealed to, and a changed seal does not open', () => {
  const env = seal(pub('ik:peer-x'), 'R1');
  assert.equal(unseal('ik:peer-x', env), 'R1');
  assert.equal(unseal('ik:peer-y', env), null);
  assert.equal(unseal('ik:peer-x', { ...env, check: '0000000000000000' }), null);
  assert.equal(unseal('ik:peer-x', { ...env, secret_label: 'R2' }), null);
  assert.equal(unseal('ik:peer-x', null), null);
});

test('a catalogue the reference makes passes the checks of endpoint discovery, and its parts are what the contract says', () => {
  const w = one();
  const d = w.peers['peer-a'].doc;
  const ctx = (extra = {}) => ({ pinned: null, invitation: { deployment_id: w.depId }, now: 0, ...extra });
  assert.deepEqual(checkCatalogue(d, ctx()), { ok: true });
  assert.equal(d.deployment_id, deploymentIdOf(d.genesis_key));
  assert.equal(d.deployment_id, w.depId);
  assert.equal(d.expires_at - d.issued_at, PARAMS.catalogue_validity_s);
  assert.equal(d.root_chain.length, 1);
  assert.equal(d.root_chain[0].from, d.genesis_key);
  assert.equal(d.root_chain[0].to, d.root_key);
  assert.equal(checkCatalogue(d, ctx({ now: d.expires_at })).reason, 'expired');
  assert.equal(checkCatalogue({ ...d, version: 9 }, ctx()).reason, 'bad_signature');
  assert.equal(checkCatalogue(d, ctx({ invitation: { deployment_id: 'dep_00000000000000000000000000000000' } })).reason, 'deployment_mismatch');
  const rebuilt = buildCatalogue({ depId: d.deployment_id, genesisLabel: 'G', rootLabel: 'R1', chain: [link('G', 'R1')], version: 4, now: 10, endpoints: [{ id: 'x', kind: 'local' }, { id: 'x', kind: 'proxy', endpoint: 'ep-proxy-x-1', origin: 'https://p.example.org' }], revoked: ['gone'] });
  assert.deepEqual(checkCatalogue(rebuilt, ctx({ now: 10 })), { ok: true });
  assert.equal(rebuilt.endpoints[0].id, 'ep-x');
  assert.equal(rebuilt.endpoints[1].id, 'ep-proxy-x-1');
  assert.equal(rebuilt.endpoints[1].origin, 'https://p.example.org');
  assert.equal(rebuilt.endpoints[1].instance_key, rebuilt.endpoints[0].instance_key);
  assert.equal(rebuilt.endpoints[0].origin, 'https://x.example.org');
  assert.deepEqual(rebuilt.revoked_instances, ['gone']);
  assert.equal(verifySig(pub('ik:a'), { x: 1 }, sign('ik:a', { x: 1 })), true);
});

test('an invitation is made only by an authorized administrator, binds what the contract says, and is bounded', () => {
  const w = one();
  const a = w.peers['peer-a'];
  const inv = a.createInvitation({ admin: ADMIN, kind: 'cloud' });
  assert.equal(inv.status, 201);
  assert.deepEqual(inv.invitation, { contract: contractOf(), deployment_id: w.depId, code_id: 'inv-peer-a-1', inviting_instance: 'peer-a', origin: 'https://peer-a.example.org', kind: 'cloud', min_catalogue_version: 1, expires_at: 900 });
  assert.equal(JSON.stringify(inv.invitation).includes(inv.pairing_code), false);
  assert.equal(a.createInvitation({ admin: 'user-1' }).code, 'not_admin');
  assert.equal(a.createInvitation({ admin: 'nobody' }).code, 'not_admin');
  assert.equal(a.createInvitation({ admin: ADMIN, kind: 'proxy' }).code, 'bad_kind');
  assert.equal(a.createInvitation({ admin: ADMIN, ttl: 901 }).code, 'ttl_too_long');
  assert.equal(a.createInvitation({ admin: ADMIN, ttl: 900 }).status, 201);
  assert.equal(a.createInvitation({ admin: ADMIN, ttl: 0 }).code, 'ttl_too_long');
  assert.equal(a.createInvitation({ admin: ADMIN, ttl: 1.5 }).code, 'ttl_too_long');
  assert.equal(a.createInvitation({ admin: ADMIN, ttl: 60 }).invitation.expires_at, 60);
  assert.equal(a.cancelInvitation('inv-peer-a-99', ADMIN).code, 'unknown_code');
  assert.equal(a.cancelInvitation('inv-peer-a-1', 'user-1').code, 'not_admin');
  const listed = a.listInvitations(ADMIN);
  assert.equal(listed.shows_code, false);
  assert.equal(JSON.stringify(listed).includes(inv.pairing_code), false);
  assert.equal(JSON.stringify([...a.invites.values()]).includes(inv.pairing_code), false);
  a.up;
  w.fed.downSet.add('peer-a');
  assert.equal(a.createInvitation({ admin: ADMIN }).code, 'unreachable');
});

test('a user disabled by a revocation, and a lifted one, are tracked as federation does', () => {
  const w = one({ admins: [ADMIN, 'admin-2'] });
  const a = w.peers['peer-a'];
  assert.equal(a.createInvitation({ admin: 'admin-2' }).status, 201);
  a.fed.emit({ kind: 'revocation', entity: 'rev-1', data: { target_kind: 'user', target_id: 'admin-2', reason: 'disabled' } });
  assert.equal(a.createInvitation({ admin: 'admin-2' }).code, 'not_admin');
  a.fed.emit({ kind: 'lift', entity: 'lift-1', data: { revocation_id: 'rev-1' } });
  assert.equal(a.createInvitation({ admin: 'admin-2' }).status, 201);
  assert.equal(a.createInvitation({ admin: 'user-1' }).code, 'not_admin');
});

test('the lifetime of a code ends at its last second, and a presentation after it is refused', () => {
  const w = one();
  const inv = w.peers['peer-a'].createInvitation({ admin: ADMIN });
  const j = new Joiner(w, { id: 'n1' });
  w.advance(PARAMS.code_ttl_s - 1);
  j.hello(inv.invitation, 'peer-a');
  assert.equal(j.present({ code: inv.pairing_code }).status, 202);
  const w2 = one();
  const inv2 = w2.peers['peer-a'].createInvitation({ admin: ADMIN });
  const k = new Joiner(w2, { id: 'n1' });
  w2.advance(PARAMS.code_ttl_s);
  k.hello(inv2.invitation, 'peer-a');
  const late = k.present({ code: inv2.pairing_code });
  assert.equal(late.code, 'code_expired');
  assert.equal(late.status, 410);
  const w3 = one();
  const inv3 = w3.peers['peer-a'].createInvitation({ admin: ADMIN, ttl: 60 });
  const m = new Joiner(w3, { id: 'n1' });
  w3.advance(61);
  m.hello(inv3.invitation, 'peer-a');
  assert.equal(m.present({ code: inv3.pairing_code }).code, 'code_expired');
});

test('a code is counted, five wrong ones lock it, and a code spent or cancelled is refused', () => {
  const w = one();
  const { inv, j } = ready(w);
  const rec = () => w.peers['peer-a'].invites.get(inv.invitation.code_id);
  for (let k = 1; k <= 4; k++) {
    j.hello(inv.invitation, 'peer-a');
    const r = j.present({ code: 'ZZZZ-ZZZZ-ZZZZ' });
    assert.equal(r.code, 'wrong_code');
    assert.equal(r.attempts_left, 5 - k);
    assert.equal(rec().attempts, k);
  }
  j.hello(inv.invitation, 'peer-a');
  assert.equal(j.present({ code: inv.pairing_code }).status, 202);
  const w2 = one();
  const b = ready(w2);
  for (let k = 0; k < 5; k++) { b.j.hello(b.inv.invitation, 'peer-a'); b.j.present({ code: 'ZZZZ-ZZZZ-ZZZZ' }); }
  b.j.hello(b.inv.invitation, 'peer-a');
  const locked = b.j.present({ code: b.inv.pairing_code });
  assert.equal(locked.code, 'code_locked');
  assert.equal(locked.status, 429);
  const w3 = one();
  const c = ready(w3);
  assert.equal(c.j.present({ code: c.inv.pairing_code }).status, 202);
  const d = new Joiner(w3, { id: 'n2' });
  d.hello(c.inv.invitation, 'peer-a');
  assert.equal(d.present({ code: c.inv.pairing_code }).code, 'code_used');
  const w4 = one();
  const e = ready(w4);
  w4.peers['peer-a'].cancelInvitation(e.inv.invitation.code_id, ADMIN);
  assert.equal(e.j.present({ code: e.inv.pairing_code }).code, 'code_revoked');
});

test('a presentation that fails for another reason does not spend or count the code, and a malformed one is not a guess', () => {
  const w = two();
  const { inv, j } = ready(w);
  const rec = () => w.peers['peer-a'].invites.get(inv.invitation.code_id);
  const again = (opt) => { j.hello(inv.invitation, 'peer-a'); return j.present({ code: inv.pairing_code, opt }); };
  assert.equal(again({ proof_label: 'ik:thief' }).code, 'bad_possession_proof');
  assert.equal(again({ instance_id: 'peer-b' }).code, 'instance_id_taken');
  assert.equal(again({ instance_key: pub('ik:peer-b') }).code, 'key_in_use');
  assert.equal(again({ instance_id: 'Bad_Id' }).code, 'bad_instance_id');
  assert.equal(again({ instance_id: '' }).code, 'bad_instance_id');
  assert.equal(again({ kind: 'cloud' }).code, 'kind_mismatch');
  assert.equal(rec().used, false);
  assert.equal(rec().attempts, 0);
  j.hello(inv.invitation, 'peer-a');
  assert.equal(j.present({ code: 'ab' }).code, 'bad_code_format');
  assert.equal(rec().attempts, 0);
  assert.equal(again({}).status, 202);
  assert.equal(rec().used, true);
  // the code is normalised: lower case, spaces and hyphens ignored
  const w2 = one();
  const x = ready(w2);
  assert.equal(x.j.present({ code: x.inv.pairing_code.toLowerCase().replace(/-/g, ' ') }).status, 202);
  const w3 = one();
  const y = ready(w3);
  assert.equal(y.j.present({ code: y.inv.pairing_code.replace(/-/g, '') }).status, 202);
});

test('the new peer verifies before it sends, and what it verifies is the catalogue and the inviting instance', () => {
  const w = two();
  const inv = w.peers['peer-a'].createInvitation({ admin: ADMIN }).invitation;
  const j = new Joiner(w, { id: 'n1' });
  assert.equal(j.present({ code: 'ZZZZ-ZZZZ-ZZZZ' }).code, 'verify_first');
  assert.equal(j.codeSentTo.length, 0);
  assert.equal(j.hello({ ...inv, deployment_id: 'dep_00000000000000000000000000000000' }, 'peer-a').code, 'foreign_deployment');
  assert.equal(j.hello(inv, 'peer-b').code, 'wrong_inviting_instance');
  assert.equal(j.hello({ ...inv, inviting_instance: 'peer-x' }, 'peer-a').reason, 'not_listed');
  assert.equal(j.hello({ ...inv, min_catalogue_version: 2 }, 'peer-a').code, 'catalogue_stale');
  assert.equal(j.hello(inv, 'peer-nowhere').code, 'unreachable');
  assert.equal(j.hello(inv, 'peer-a').verified, true);
  for (const [kind, reason] of [['other_deployment', 'deployment_mismatch'], ['right_id_wrong_genesis', 'genesis_mismatch'], ['bad_signature', 'bad_signature'], ['tampered_endpoint', 'bad_signature'], ['chain_broken', 'bad_chain'], ['expired', 'expired']]) {
    const v = new Joiner(w, { id: 'n2' });
    w.advance(10);
    w.peers['peer-a'].forged = w.forge(kind, w.peers['peer-a'].doc);
    const r = v.hello(inv, 'peer-a');
    assert.equal(r.code, 'catalogue_rejected', kind);
    assert.equal(r.reason, reason, kind);
    assert.equal(v.verified, null);
    assert.equal(v.present({ code: 'ZZZZ-ZZZZ-ZZZZ' }).code, 'verify_first');
  }
  w.peers['peer-a'].forged = w.forge('wrong_identity', w.peers['peer-a'].doc);
  assert.equal(new Joiner(w, { id: 'n3' }).hello(inv, 'peer-a').reason, 'bad_answer');
  w.peers['peer-a'].forged = null;
  const unchecked = new Joiner(w, { id: 'n4' });
  assert.equal(unchecked.hello(inv, 'peer-b', { unchecked: true }).verified, true);
  assert.equal(unchecked.present({ code: 'ZZZZ-ZZZZ-ZZZZ' }).code, 'wrong_inviting_instance');
});

test('a challenge answers one presentation and is good for 120 seconds', () => {
  const w = one();
  const { inv, j } = ready(w);
  w.advance(PARAMS.challenge_ttl_s);
  assert.equal(j.present({ code: 'ZZZZ-ZZZZ-ZZZZ' }).code, 'wrong_code');
  assert.equal(j.present({ code: inv.pairing_code }).code, 'stale_challenge');
  j.hello(inv.invitation, 'peer-a');
  w.advance(PARAMS.challenge_ttl_s + 1);
  assert.equal(j.present({ code: inv.pairing_code }).code, 'stale_challenge');
  assert.equal(j.present({ code: inv.pairing_code, opt: { challenge: 'ch-peer-a-77' } }).code, 'stale_challenge');
  const k = new Joiner(w, { id: 'n2' });
  k.hello(inv.invitation, 'peer-a');
  assert.equal(k.present({ code: inv.pairing_code, opt: { deployment_id: 'dep_00000000000000000000000000000000' } }).code, 'foreign_deployment');
});

test('a join is pending, expires after 3600 seconds, and is approved only by an administrator at a peer that holds the root', () => {
  const w = one({ admins: [ADMIN, 'admin-2'] });
  const a = w.peers['peer-a'];
  const r = ready(w);
  assert.equal(r.j.present({ code: r.inv.pairing_code }).state, 'pending');
  assert.equal(r.j.complete('peer-a').code, 'approval_required');
  assert.equal(a.doc.version, 1);
  assert.equal(a.approve('join-peer-a-1', 'user-1').code, 'not_admin');
  assert.equal(a.approve('join-peer-a-9', ADMIN).code, 'join_not_pending');
  w.advance(PARAMS.approval_window_s);
  const ok = a.approve('join-peer-a-1', ADMIN);
  assert.equal(ok.status, 200);
  assert.equal(ok.catalogue_version, 2);
  assert.equal(a.approve('join-peer-a-1', ADMIN).code, 'join_not_pending');
  const w2 = one();
  const s = ready(w2);
  s.j.present({ code: s.inv.pairing_code });
  w2.advance(PARAMS.approval_window_s + 1);
  assert.equal(s.j.complete('peer-a').code, 'approval_expired');
  assert.equal(w2.peers['peer-a'].approve('join-peer-a-1', ADMIN).code, 'approval_expired');
  assert.equal(w2.peers['peer-a'].approve('join-peer-a-1', ADMIN).code, 'join_not_pending');
  const w3 = one();
  const q = ready(w3);
  q.j.present({ code: q.inv.pairing_code });
  assert.equal(w3.peers['peer-a'].reject('join-peer-a-1', 'user-1').code, 'not_admin');
  assert.equal(w3.peers['peer-a'].reject('join-peer-a-1', ADMIN).rejected, true);
  assert.equal(q.j.complete('peer-a').code, 'join_rejected');
  assert.equal(w3.peers['peer-a'].reject('join-peer-a-1', ADMIN).code, 'join_not_pending');
  const w4 = two({ peers: { 'peer-a': { kind: 'cloud' }, 'peer-b': { kind: 'cloud', signer: false } } });
  const t = ready(w4, 'peer-b');
  t.j.present({ code: t.inv.pairing_code });
  assert.equal(w4.peers['peer-b'].approve('join-peer-b-1', ADMIN).code, 'root_not_held');
  assert.equal(w4.peers['peer-b'].canSign(), false);
  assert.equal(w4.peers['peer-a'].canSign(), true);
});

test('approval makes the next catalogue version and a registry event, and the new peer serves only after it has converged', () => {
  const w = two();
  const { a, c } = joined(w, 'peer-a', 'n1', { signer: true });
  assert.equal(a.signer, true);
  assert.equal(c.state, 'joining');
  const pa = w.peers['peer-a'];
  assert.equal(pa.doc.version, 2);
  assert.equal(pa.doc.root_chain.length, 1);
  assert.deepEqual(pa.doc.endpoints.map((e) => e.instance_id), ['peer-a', 'peer-b', 'n1']);
  assert.equal(pa.doc.endpoints[2].kind, 'local');
  assert.deepEqual(checkCatalogue(pa.doc, { pinned: { deployment_id: w.depId, root_key: pa.doc.root_key, version: 1, digests: {} }, now: 0 }), { ok: true });
  const reg = pa.fed.value('peer', 'n1');
  assert.deepEqual(reg, { state: 'active', approval: { by: ADMIN, at: 0, action: 'approve_join', join_id: 'join-peer-a-1', signer: true, fingerprint: fingerprintOf(pub('ik:n1')) } });
  const n = w.peers.n1;
  assert.equal(n.serving, false);
  assert.equal(n.signIn('user-1').code, 'not_converged');
  assert.equal(n.emit({ kind: 'setting', entity: 'x', data: { scope: 'deployment', key: 'x', value: 1 } }).code, 'not_converged');
  assert.equal(n.createInvitation({ admin: ADMIN }).code, 'not_converged');
  assert.equal(n.listInvitations(ADMIN).code, 'not_converged');
  assert.equal(n.approve('join-n1-1', ADMIN).code, 'not_converged');
  assert.equal(n.handlePresent({ deployment_id: w.depId }).code, 'not_converged');
  w.fed.heal('n1', 'peer-b');
  assert.equal(n.pull('peer-b').code, 'unknown_instance');
  assert.equal(n.pull('peer-a').converged, true);
  assert.equal(n.serving, true);
  assert.equal(n.signIn('user-1').allowed, true);
  assert.equal(n.fed.digest(), pa.fed.digest());
  assert.equal(n.rootLabel, null);
  assert.equal(n.canSign(), false);
});

test('the root key is delivered only to a signer-named peer that has converged, with a fresh signed report, sealed to its listed key', () => {
  const w = two({ peers: { 'peer-a': { kind: 'cloud' }, 'peer-b': { kind: 'cloud', signer: false } } });
  joined(w, 'peer-a', 'n1', { signer: true });
  const a = w.peers['peer-a'];
  const n = w.peers.n1;
  assert.equal(a.deliverRoot('n1', n.vectorReport()).code, 'not_converged');
  n.pull('peer-a');
  const rep = n.vectorReport();
  assert.equal(rep.instance_id, 'n1');
  assert.equal(verifySig(pub('ik:n1'), { instance_id: rep.instance_id, at: rep.at, vector: rep.vector }, rep.signature), true);
  assert.equal(a.deliverRoot('n1', { ...rep, vector: { ...rep.vector, 'peer-a': 99 } }).code, 'bad_report');
  assert.equal(a.deliverRoot('n1', { ...rep, instance_id: 'peer-b' }).code, 'bad_report');
  assert.equal(a.deliverRoot('n1', undefined).code, 'bad_report');
  assert.equal(a.deliverRoot('peer-zz', rep).code, 'not_listed');
  assert.equal(w.peers['peer-b'].deliverRoot('n1', rep).code, 'root_not_held');
  const stale = n.vectorReport();
  w.advance(PARAMS.report_ttl_s);
  assert.equal(a.deliverRoot('n1', stale).delivered, true);
  const n2 = joined(w, 'peer-a', 'n2', { signer: true });
  void n2;
  w.peers.n2.pull('peer-a');
  const old = w.peers.n2.vectorReport();
  w.advance(PARAMS.report_ttl_s + 1);
  assert.equal(a.deliverRoot('n2', old).code, 'report_stale');
  assert.equal(n.canSign(), true);
  assert.equal(n.rootLabel, 'R1');
  assert.equal(JSON.stringify(a.fed.log).includes('secret_label'), false);
  // a peer that is behind is not given the root
  const w2 = two();
  joined(w2, 'peer-a', 'n1', { signer: true });
  w2.peers.n1.pull('peer-a');
  const behind = w2.peers.n1.vectorReport();
  w2.peers['peer-a'].fed.emit({ kind: 'setting', entity: 'z', data: { scope: 'deployment', key: 'z', value: 1 } });
  assert.equal(w2.peers['peer-a'].deliverRoot('n1', behind).code, 'not_converged');
});

test('a catalogue refresh follows the chain, refuses a lower version and another document of one version, and a replaced root', () => {
  const w = new JoinWorld({ peers: { 'peer-a': { kind: 'cloud' }, 'peer-b': { kind: 'cloud' }, 'peer-c': { kind: 'cloud' } }, links: [['peer-a', 'peer-b'], ['peer-b', 'peer-c'], ['peer-a', 'peer-c']], admins: [ADMIN] });
  const [a, b, c] = ['peer-a', 'peer-b', 'peer-c'].map((x) => w.peers[x]);
  assert.equal(a.rotateRoot().chain_length, 2);
  assert.equal(b.refreshCatalogue('peer-a').root_changed, true);
  assert.equal(b.refreshCatalogue('peer-a').root_changed, false);
  assert.equal(b.canSign(), false);
  assert.equal(b.rotateRoot().code, 'root_not_held');
  assert.equal(b.refreshCatalogue('peer-c').reason, 'unknown_root');
  assert.equal(c.refreshCatalogue('peer-a').status, 200);
  assert.equal(c.refreshCatalogue('peer-b').status, 200);
  b.rootLabel = 'R2';
  const r1 = b.rotateRoot();
  assert.equal(r1.chain_length, 3);
  assert.equal(a.refreshCatalogue('peer-b').status, 200);
  assert.equal(a.refreshCatalogue('peer-b').status, 200);
  a.doc = clone(a.doc);
  const other = buildCatalogue({ depId: w.depId, genesisLabel: 'G', rootLabel: 'R3', chain: a.doc.root_chain, version: a.doc.version, now: 5, endpoints: [{ id: 'peer-a', kind: 'cloud' }] });
  c.doc = other;
  assert.equal(a.refreshCatalogue('peer-c').reason, 'version_conflict');
  w.fed.downSet.add('peer-c');
  assert.equal(a.refreshCatalogue('peer-c').code, 'unreachable');
  assert.equal(c.refreshCatalogue('peer-a').code, 'unreachable');
  w.fed.downSet.delete('peer-c');
  w.fed.cut('peer-a', 'peer-b');
  assert.equal(a.refreshCatalogue('peer-b').code, 'unreachable');
  assert.equal(a.refreshCatalogue('peer-nowhere').code, 'unreachable');
});

test('a catalogue of a lower version, or another of the same version, is refused by a peer that holds a higher one', () => {
  const w = new JoinWorld({ peers: { 'peer-a': { kind: 'cloud' }, 'peer-b': { kind: 'cloud' }, 'peer-c': { kind: 'cloud' } }, links: [['peer-a', 'peer-b'], ['peer-b', 'peer-c'], ['peer-a', 'peer-c']], admins: [ADMIN] });
  joined(w, 'peer-a', 'n1');
  assert.equal(w.peers['peer-b'].refreshCatalogue('peer-a').status, 200);
  const r = w.peers['peer-b'].refreshCatalogue('peer-c');
  assert.equal(r.reason, 'rollback');
  assert.equal(r.status, 409);
  assert.equal(w.peers['peer-b'].doc.version, 2);
  assert.equal(w.peers['peer-c'].refreshCatalogue('peer-a').status, 200);
  assert.deepEqual(w.peers['peer-c'].doc.endpoints.map((e) => e.instance_id), ['peer-a', 'peer-b', 'peer-c', 'n1']);
});

test('a root rotation links the new root from the old, changes nothing else, and stops at sixteen links', () => {
  const w = one();
  const a = w.peers['peer-a'];
  const before = a.doc;
  const r = a.rotateRoot();
  assert.equal(r.status, 200);
  assert.equal(r.version, 2);
  assert.equal(a.doc.root_chain.length, 2);
  assert.equal(a.doc.root_chain[1].from, before.root_key);
  assert.equal(a.doc.root_chain[1].to, a.doc.root_key);
  assert.notEqual(a.doc.root_key, before.root_key);
  assert.equal(a.doc.genesis_key, before.genesis_key);
  assert.equal(a.doc.deployment_id, before.deployment_id);
  assert.deepEqual(a.doc.endpoints, before.endpoints);
  assert.equal(a.canSign(), true);
  assert.deepEqual(checkCatalogue(a.doc, { pinned: { deployment_id: w.depId, root_key: before.root_key, version: 1, digests: {} }, now: 0 }), { ok: true });
  assert.deepEqual(checkCatalogue(a.doc, { pinned: null, invitation: { deployment_id: w.depId }, now: 0 }), { ok: true });
  for (let k = 2; k < PARAMS.max_chain; k++) assert.equal(a.rotateRoot().status, 200);
  assert.equal(a.doc.root_chain.length, PARAMS.max_chain);
  assert.equal(a.rotateRoot().code, 'chain_full');
  assert.equal(a.doc.root_chain.length, PARAMS.max_chain);
});

test('a ninth endpoint is refused and an eighth is accepted', () => {
  const peers = Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((x) => [`peer-${x}`, { kind: x === 'a' ? 'local' : 'cloud' }]));
  const w = new JoinWorld({ peers, links: [], admins: [ADMIN] });
  assert.equal(w.peers['peer-a'].doc.endpoints.length, 7);
  const r = joined(w, 'peer-a', 'n1');
  assert.equal(r.a.status, 200);
  assert.equal(w.peers['peer-a'].doc.endpoints.length, 8);
  const s = ready(w, 'peer-a', 'n2');
  s.j.present({ code: s.inv.pairing_code });
  assert.equal(w.peers['peer-a'].approve('join-peer-a-2', ADMIN).code, 'too_many_endpoints');
  assert.equal(w.peers['peer-a'].fed.value('peer', 'n2'), undefined);
  assert.equal(w.peers['peer-a'].registerProxy({ admin: ADMIN, instance: 'peer-a', host: 'p.example.org' }).code, 'too_many_endpoints');
});

test('a Proxy address is an endpoint of a Local Backend: made by a signer for a local instance, and removed without a retirement', () => {
  const w = two({ peers: { 'peer-a': { kind: 'local' }, 'peer-b': { kind: 'cloud', signer: false } } });
  const a = w.peers['peer-a'];
  assert.equal(a.registerProxy({ admin: 'user-1', instance: 'peer-a', host: 'p.example.org' }).code, 'not_admin');
  assert.equal(w.peers['peer-b'].registerProxy({ admin: ADMIN, instance: 'peer-a', host: 'p.example.org' }).code, 'root_not_held');
  assert.equal(a.registerProxy({ admin: ADMIN, instance: 'peer-b', host: 'p.example.org' }).code, 'proxy_needs_local');
  assert.equal(a.registerProxy({ admin: ADMIN, instance: 'nobody', host: 'p.example.org' }).code, 'not_listed');
  const r = a.registerProxy({ admin: ADMIN, instance: 'peer-a', host: 'p.example.org' });
  assert.deepEqual([r.status, r.version, r.endpoints], [200, 2, 3]);
  const px = a.doc.endpoints.find((e) => e.kind === 'proxy');
  assert.deepEqual([px.instance_id, px.origin, px.id], ['peer-a', 'https://p.example.org', 'ep-proxy-peer-a-1']);
  assert.equal(px.instance_key, a.doc.endpoints[0].instance_key);
  assert.equal(profileOf(a.doc), 'many_local_cloud_proxy');
  const second = a.registerProxy({ admin: ADMIN, instance: 'peer-a', host: 'q.example.org' });
  assert.equal(a.doc.endpoints.find((e) => e.origin === 'https://q.example.org').id, 'ep-proxy-peer-a-2');
  void second;
  assert.equal(a.removeProxy({ admin: 'user-1', host: 'p.example.org' }).code, 'not_admin');
  assert.equal(w.peers['peer-b'].removeProxy({ admin: ADMIN, host: 'p.example.org' }).code, 'root_not_held');
  assert.equal(a.removeProxy({ admin: ADMIN, host: 'nobody.example.org' }).code, 'not_listed');
  const before = a.doc.root_key;
  const rm = a.removeProxy({ admin: ADMIN, host: 'p.example.org' });
  assert.deepEqual([rm.status, rm.rotated, rm.revoked], [200, false, false]);
  assert.equal(a.doc.root_key, before);
  assert.equal(a.doc.endpoints.some((e) => e.origin === 'https://p.example.org'), false);
  assert.equal(a.doc.endpoints.some((e) => e.origin === 'https://q.example.org'), true);
  assert.deepEqual(a.doc.revoked_instances, []);
  // a retired instance takes its Proxy addresses with it
  const w2 = new JoinWorld({ peers: { 'peer-a': { kind: 'local' }, 'peer-b': { kind: 'cloud' } }, links: [['peer-a', 'peer-b']], admins: [ADMIN], proxies: [{ for: 'peer-a', host: 'p.example.org' }] });
  assert.equal(w2.peers['peer-a'].doc.endpoints.length, 3);
  w2.peers['peer-b'].retire('peer-a', { by: ADMIN });
  w2.peers['peer-b'].fed.finishRetirement('peer-a');
  w2.peers['peer-a'].pull('peer-b');
  const wipe = w2.peers['peer-a'].wipe();
  assert.equal(w2.peers['peer-b'].removeFromCatalogue('peer-a', { report: wipe.report }).status, 200);
  assert.equal(w2.peers['peer-b'].doc.endpoints.length, 1);
});

test('retirement: confirmation, remaining peers, signers, the wipe report, removal, the owner revocation and what stays after', () => {
  const w = two();
  const a = w.peers['peer-a'];
  const b = w.peers['peer-b'];
  assert.equal(b.retire('peer-a', undefined).code, 'confirmation_required');
  assert.equal(b.removeFromCatalogue('peer-a').code, 'retire_not_complete');
  assert.equal(b.removeFromCatalogue('peer-z').code, 'not_listed');
  assert.equal(b.retire('peer-a', { by: ADMIN }).status, 201);
  assert.equal(b.removeFromCatalogue('peer-a').code, 'retire_not_complete');
  assert.equal(a.wipe().code, 'not_converged');
  assert.equal(b.fed.finishRetirement('peer-a').status, 201);
  assert.equal(b.removeFromCatalogue('peer-a').code, 'report_missing');
  assert.equal(a.pull('peer-b').code, 'peer_retired');
  const w1 = a.wipe();
  assert.equal(w1.wiped, true);
  assert.equal(a.wiped, true);
  assert.equal(a.up, false);
  assert.equal(a.doc, null);
  assert.equal(a.rootLabel, null);
  assert.equal(a.serving, false);
  assert.equal(a.invites.size + a.pending.size + a.sessions.size, 0);
  assert.equal(a.fed.log.length, 0);
  assert.equal(w1.report.instance_id, 'peer-a');
  assert.equal(verifySig(pub('ik:peer-a'), { instance_id: w1.report.instance_id, final_seq: w1.report.final_seq, at: w1.report.at }, w1.report.signature), true);
  assert.equal(b.removeFromCatalogue('peer-a', { report: { ...w1.report, final_seq: w1.report.final_seq + 1 } }).code, 'bad_report');
  assert.equal(b.removeFromCatalogue('peer-a', { report: { ...w1.report, instance_id: 'peer-b' } }).code, 'bad_report');
  assert.equal(b.removeFromCatalogue('peer-a', { report: { ...w1.report, signature: 'sig:0' } }).code, 'bad_report');
  const before = b.doc;
  const rm = b.removeFromCatalogue('peer-a', { report: w1.report });
  assert.deepEqual([rm.status, rm.version, rm.rotated, rm.revoked], [200, 2, true, true]);
  assert.deepEqual(b.doc.revoked_instances, ['peer-a']);
  assert.deepEqual(b.doc.endpoints.map((e) => e.instance_id), ['peer-b']);
  assert.equal(b.doc.root_chain.length, 2);
  assert.notEqual(b.doc.root_key, before.root_key);
  assert.equal(b.canSign(), true);
  assert.equal(b.fed.catalogue.revoked.has('peer-a'), true);
  assert.equal(b.fed.catalogue.version, 2);
  // the report of a peer that did not wipe does not exist
  const w2 = two();
  w2.peers['peer-a'].fed.emit({ kind: 'setting', entity: 'k', data: { scope: 'deployment', key: 'k', value: 1 } });
  w2.fed.cut('peer-a', 'peer-b');
  w2.peers['peer-a'].fed.emit({ kind: 'setting', entity: 'unseen', data: { scope: 'deployment', key: 'unseen', value: 1 } });
  w2.peers['peer-b'].retire('peer-a', { by: ADMIN });
  w2.peers['peer-b'].fed.finishRetirement('peer-a');
  w2.fed.heal('peer-a', 'peer-b');
  w2.peers['peer-a'].pull('peer-b');
  const kept = w2.peers['peer-a'].wipe();
  assert.deepEqual([kept.wiped, kept.code], [false, 'unreplicated_events']);
  assert.equal(kept.report, undefined);
  assert.equal(w2.peers['peer-a'].wiped, false);
  assert.equal(w2.peers['peer-a'].doc !== null, true);
  assert.equal(w2.peers['peer-a'].fed.log.length > 0, true);
  // the owner's revocation
  assert.equal(w2.peers['peer-b'].removeFromCatalogue('peer-a', { owner: { by: 'user-1', action: 'revoke_retired_key' } }).code, 'not_admin');
  assert.equal(w2.peers['peer-b'].removeFromCatalogue('peer-a', { owner: { by: ADMIN, action: 'other' } }).code, 'confirmation_required');
  assert.equal(w2.peers['peer-b'].removeFromCatalogue('peer-a', { owner: { by: ADMIN, action: 'revoke_retired_key' } }).revoked, true);
  assert.equal(w2.peers['peer-a'].pull('peer-b').code, 'instance_revoked');
  assert.equal(w2.peers['peer-a'].fed.log.length > 0, true);
});

test('a retirement is refused when it would leave no peer or no signer', () => {
  const w = two({ peers: { 'peer-a': { kind: 'cloud' }, 'peer-b': { kind: 'cloud', signer: false } } });
  const a = w.peers['peer-a'];
  const b = w.peers['peer-b'];
  assert.equal(a.retire('peer-a', { by: ADMIN }).code, 'last_signer');
  assert.equal(b.retire('peer-a', { by: ADMIN }).code, 'last_signer');
  assert.equal(b.retire('peer-b', { by: ADMIN }).status, 201);
  const solo = one();
  assert.equal(solo.peers['peer-a'].retire('peer-a', { by: ADMIN }).code, 'no_remaining_peer');
  const w2 = two();
  assert.equal(w2.peers['peer-a'].retire('peer-a', { by: ADMIN }).status, 201);
  w2.peers['peer-b'].pull('peer-a');
  assert.equal(w2.peers['peer-b'].retire('peer-b', { by: ADMIN }).code, 'no_remaining_peer');
  assert.equal(w2.peers['peer-b'].retire('peer-b', undefined).code, 'confirmation_required');
  assert.equal(w2.peers['peer-b'].fed.registryState('peer-b'), 'active');
  // a signer may go once another peer holds the root
  const w3 = two();
  assert.equal(w3.peers['peer-a'].retire('peer-a', { by: ADMIN }).status, 201);
});

test('a continuity package holds public data only and is checked for its passphrase, its integrity and its lifetime', () => {
  const w = two();
  const doc = w.peers['peer-a'].doc;
  const pkg = makePackage({ doc, passphrase: 'pp', id: 'pkg-1', now: 5, endpoints: ['https://a.example.org'] });
  assert.equal(pkg.sealed, true);
  assert.equal(pkg.body.expires_at, 5 + PARAMS.package_ttl_s);
  assert.equal(pkg.body.deployment_id, doc.deployment_id);
  assert.equal(pkg.body.genesis_key, doc.genesis_key);
  assert.equal(pkg.body.catalogue_version, 1);
  assert.equal(/private|secret|password|seed/.test(JSON.stringify(pkg)), false);
  assert.equal(openPackage(pkg, 'wrong', 6).code, 'package_passphrase');
  const ok = openPackage(pkg, 'pp', 6);
  assert.equal(ok.status, 200);
  assert.equal(openPackage(pkg, 'pp', 5 + PARAMS.package_ttl_s - 1).status, 200);
  assert.equal(openPackage(pkg, 'pp', 5 + PARAMS.package_ttl_s).code, 'package_expired');
  const t = clone(pkg);
  t.body.catalogue_version = 9;
  assert.equal(openPackage(t, 'pp', 6).code, 'package_tampered');
  const inv = invitationFromPackage(ok.package);
  assert.deepEqual([inv.code_id, inv.inviting_instance, inv.via, inv.min_catalogue_version], [null, null, 'package', 1]);
  // the join it carries has no code and still waits for approval
  const j = new Joiner(w, { id: 'n1' });
  assert.equal(j.hello(inv, 'peer-a').verified, true);
  assert.equal(j.present({ code: undefined }).state, 'pending');
  assert.equal(j.complete('peer-a').code, 'approval_required');
  assert.equal(w.peers['peer-a'].approve('join-peer-a-1', ADMIN).status, 200);
  // at most five undecided at one peer
  const w2 = one();
  const inv2 = invitationFromPackage(openPackage(makePackage({ doc: w2.peers['peer-a'].doc, passphrase: 'pp', id: 'p', now: 0, endpoints: [] }), 'pp', 0).package);
  for (let k = 1; k <= PARAMS.max_pending; k++) {
    const x = new Joiner(w2, { id: `n${k}` });
    x.hello(inv2, 'peer-a');
    assert.equal(x.present({ code: undefined }).status, 202, `n${k}`);
  }
  const six = new Joiner(w2, { id: 'n6' });
  six.hello(inv2, 'peer-a');
  assert.equal(six.present({ code: undefined }).code, 'too_many_pending');
  w2.peers['peer-a'].reject('join-peer-a-1', ADMIN);
  six.hello(inv2, 'peer-a');
  assert.equal(six.present({ code: undefined }).status, 202);
});

test('a peer cut off for more than 3600 seconds invites, presents and approves nothing', () => {
  const w = two();
  const a = w.peers['peer-a'];
  const r = ready(w);
  w.fed.cut('peer-a', 'peer-b');
  w.advance(3600);
  assert.equal(a.createInvitation({ admin: ADMIN }).status, 201);
  w.advance(1);
  assert.equal(a.createInvitation({ admin: ADMIN }).code, 'authorization_stale');
  assert.equal(a.listInvitations(ADMIN).code, 'authorization_stale');
  assert.equal(a.cancelInvitation('inv-peer-a-1', ADMIN).code, 'authorization_stale');
  assert.equal(a.approve('join-peer-a-1', ADMIN).code, 'authorization_stale');
  assert.equal(a.reject('join-peer-a-1', ADMIN).code, 'authorization_stale');
  assert.equal(r.j.present({ code: r.inv.pairing_code }).code, 'authorization_stale');
  // a peer with no peers is never isolated
  const solo = one();
  solo.advance(100000);
  assert.equal(solo.peers['peer-a'].createInvitation({ admin: ADMIN }).status, 201);
});

test('the pairing code is never in a log, and the root key is never in a log or a document', () => {
  const w = two();
  const { inv } = joined(w, 'peer-a', 'n1', { signer: true });
  w.peers.n1.pull('peer-a');
  w.peers['peer-a'].deliverRoot('n1', w.peers.n1.vectorReport());
  w.sync();
  for (const p of Object.values(w.peers)) {
    const text = JSON.stringify(p.fed.log) + JSON.stringify(p.doc);
    assert.equal(text.includes(inv.pairing_code), false, p.id);
    assert.equal(text.includes('secret_label'), false, p.id);
    assert.equal(text.includes('"R1"'), false, p.id);
  }
});

test('a backup holds the snapshot and the catalogue and no key, and a recovery needs every one of its checks', () => {
  const w = two();
  w.peers['peer-a'].fed.emit({ kind: 'credential', entity: 'cred-1', data: { source_id: 's', kind: 'native', state: 'active' } });
  w.sync();
  const bk = w.backup('peer-a', 'bk1');
  assert.equal(bk.has_secret_field, false);
  const b = w.owner.backups.bk1;
  assert.equal(b.deployment_id, w.depId);
  assert.equal(b.taken_from, 'peer-a');
  assert.equal(b.catalogue.version, 1);
  assert.equal(b.sealed_with, 'passphrase');
  assert.equal(b.entries.length, w.peers['peer-a'].fed.compacted().length);
  assert.equal(b.vector['peer-a'], w.peers['peer-a'].fed.have('peer-a'));
  w.fed.downSet.add('peer-a');
  assert.equal(w.backup('peer-a', 'bk2').code, 'unreachable');
  const rec = (o) => w.recover({ host: 'peer-r', kind: 'local', deployment_id: w.depId, key: 'G', backup: 'bk1', holder: 'owner', passphrase: PASS, ...o });
  assert.equal(rec({ key: null }).code, 'recovery_key_required');
  assert.equal(rec({ key: undefined }).code, 'recovery_key_required');
  assert.equal(rec({ key: 'G-other' }).code, 'recovery_key_wrong');
  assert.equal(rec({ backup: 'nope' }).code, 'recovery_backup_foreign');
  w.owner.backups.foreign = { ...b, deployment_id: 'dep_00000000000000000000000000000000' };
  assert.equal(rec({ backup: 'foreign' }).code, 'recovery_backup_foreign');
  w.owner.backups.altered = { ...b, taken_at: 5 };
  assert.equal(rec({ backup: 'altered' }).code, 'backup_tampered');
  const alive = rec({});
  assert.equal(alive.code, 'recovery_not_needed');
  assert.deepEqual(alive.answering, ['peer-b']);
  w.fed.downSet.add('peer-b');
  assert.equal(rec({ passphrase: 'wrong' }).code, 'recovery_passphrase_wrong');
  assert.equal(rec({ passphrase: undefined }).code, 'recovery_passphrase_wrong');
  assert.equal(rec({ passphrase: '' }).code, 'recovery_passphrase_wrong');
  assert.equal(rec({ key: null, passphrase: 'wrong' }).code, 'recovery_key_required');
  assert.equal(rec({ key: 'G-other', passphrase: 'wrong' }).code, 'recovery_passphrase_wrong');
  assert.equal(w.peers['peer-r'], undefined);
  assert.equal(rec({ host: 'peer-b' }).code, 'instance_id_taken');
  assert.equal(rec({ host: 'Bad_Host' }).code, 'instance_id_taken');
  assert.equal(w.peers['peer-r'], undefined);
  const known = w.recover({ host: 'peer-r', kind: 'local', deployment_id: w.depId, key: 'G', holder: 'owner', passphrase: PASS, known: ['peer-q'] });
  assert.equal(known.status, 200);
  assert.deepEqual(w.peers['peer-r'].doc.revoked_instances, ['peer-q']);
});

test('a recovery makes a new instance and chain, restores the snapshot, retires the old peers, revokes credentials and voids the old ones', () => {
  const w = two();
  w.peers['peer-a'].fed.emit({ kind: 'credential', entity: 'cred-1', data: { source_id: 's', kind: 'native', state: 'active' } });
  w.peers['peer-a'].fed.emit({ kind: 'credential', entity: 'cred-2', data: { source_id: 't', kind: 'native', state: 'revoked' } });
  w.peers['peer-a'].fed.emit({ kind: 'consent', entity: 'consent-1', data: { source_id: 's', state: 'granted', deletion: false } });
  w.sync();
  w.backup('peer-a', 'bk1');
  const ses = w.peers['peer-a'].issueSession('user-1');
  const grant = w.peers['peer-a'].signGrant('peer-r', 'user-1');
  w.peers['peer-a'].fed.emit({ kind: 'setting', entity: 'late', data: { scope: 'deployment', key: 'late', value: 1 } });
  w.fed.downSet.add('peer-a');
  w.fed.downSet.add('peer-b');
  const r = w.recover({ host: 'peer-r', kind: 'local', deployment_id: w.depId, key: 'G', backup: 'bk1', holder: 'owner', passphrase: PASS });
  assert.deepEqual([r.status, r.same_deployment, r.catalogue_version, r.root_chain_length, r.revoked_credentials, r.backup_used], [200, true, STEP + 1, 1, 1, true]);
  assert.deepEqual(r.retired_instances, ['peer-a', 'peer-b']);
  assert.deepEqual(r.instances, ['peer-r']);
  assert.equal(r.restored_entries > 0, true);
  const n = w.peers['peer-r'];
  const d = n.doc;
  assert.deepEqual(checkCatalogue(d, { pinned: null, invitation: { deployment_id: w.depId }, now: 0 }), { ok: true });
  assert.equal(d.root_chain.length, 1);
  assert.equal(d.root_chain[0].from, d.genesis_key);
  assert.equal(d.root_chain[0].to, d.root_key);
  assert.notEqual(d.root_key, w.peers['peer-a'].doc.root_key);
  assert.equal(d.genesis_key, w.peers['peer-a'].doc.genesis_key);
  assert.deepEqual(d.endpoints.map((e) => e.instance_id), ['peer-r']);
  assert.deepEqual(d.revoked_instances, ['peer-a', 'peer-b']);
  assert.equal(d.version, STEP + 1);
  assert.equal(n.canSign(), true);
  assert.equal(n.serving, true);
  assert.equal(n.fed.authzAge(), 0);
  assert.equal(n.fed.value('credential', 'cred-1').state, 'revoked');
  assert.equal(n.fed.value('credential', 'cred-2').state, 'revoked');
  assert.equal(n.fed.value('consent', 'consent-1').state, 'granted');
  assert.equal(n.fed.value('setting', 'late'), undefined);
  assert.equal(n.fed.registryState('peer-a'), 'retired');
  assert.equal(n.fed.registryState('peer-b'), 'retired');
  assert.equal(n.fed.registryState('peer-r'), 'active');
  assert.deepEqual(n.fed.folded().peers.get('peer-r').data.approval, { by: 'owner', at: 0, action: 'cold_recovery', signer: true });
  assert.equal(n.fed.folded().peers.get('peer-a').data.final_seq, w.owner.backups.bk1.vector['peer-a']);
  assert.equal(n.fed.folded().peers.get('peer-a').data.acked_by, 'peer-r');
  assert.equal(n.checkSession(ses).code, 'unknown_session');
  w.peers['peer-a'].up;
  assert.equal(n.acceptGrant(grant).code, 'instance_revoked');
  assert.equal(n.acceptGrant({ ...grant, issuer: 'peer-q' }).code, 'unknown_instance');
  assert.equal(n.signIn('user-1').allowed, true);
  const fresh = w.recover.length;
  void fresh;
});

test('a recovery from the key alone makes an empty Deployment, and an old peer that returns can neither read it nor follow it nor wipe', () => {
  const w = two();
  w.peers['peer-a'].fed.emit({ kind: 'setting', entity: 'later', data: { scope: 'deployment', key: 'later', value: 1 } });
  w.fed.downSet.add('peer-a');
  w.fed.downSet.add('peer-b');
  const r = w.recover({ host: 'peer-r', kind: 'local', deployment_id: w.depId, key: 'G', holder: 'owner', passphrase: PASS, known: ['peer-a', 'peer-b'] });
  assert.deepEqual([r.status, r.catalogue_version, r.restored_entries, r.backup_used, r.retired_instances], [200, STEP, 0, false, []]);
  const n = w.peers['peer-r'];
  assert.equal(n.fed.value('user', 'user-1'), undefined);
  assert.equal(n.signIn('user-1').code, 'user_not_authorized');
  assert.equal(n.createInvitation({ admin: ADMIN }).code, 'not_admin');
  w.fed.downSet.clear();
  w.fed.heal('peer-a', 'peer-r');
  assert.equal(w.peers['peer-a'].pull('peer-r').code, 'instance_revoked');
  assert.equal(w.peers['peer-a'].refreshCatalogue('peer-r').reason, 'unknown_root');
  assert.equal(w.peers['peer-a'].wipe().code, 'not_converged');
  assert.equal(w.peers['peer-a'].fed.log.length > 0, true);
  assert.equal(w.peers['peer-a'].fed.value('setting', 'later') !== undefined, true);
  assert.equal(w.peers['peer-a'].wiped, false);
});

test('a newcomer enrols after a recovery from the Deployment id alone, and an older catalogue than its invitation is refused', () => {
  const w = two();
  w.backup('peer-a', 'bk1');
  w.fed.downSet.add('peer-a');
  w.fed.downSet.add('peer-b');
  w.recover({ host: 'peer-r', kind: 'local', deployment_id: w.depId, key: 'G', backup: 'bk1', holder: 'owner', passphrase: PASS });
  w.fed.downSet.delete('peer-a');
  const inv = w.peers['peer-r'].createInvitation({ admin: ADMIN });
  assert.equal(inv.status, 201);
  assert.equal(inv.invitation.min_catalogue_version, STEP + 1);
  const j = new Joiner(w, { id: 'n1' });
  assert.equal(j.hello({ ...inv.invitation, inviting_instance: 'peer-a' }, 'peer-a').code, 'catalogue_stale');
  assert.equal(j.hello(inv.invitation, 'peer-r').verified, true);
  assert.equal(j.present({ code: inv.pairing_code }).status, 202);
  assert.equal(w.peers['peer-r'].approve('join-peer-r-1', ADMIN).status, 200);
  assert.equal(j.complete('peer-r').state, 'joining');
  assert.equal(w.peers.n1.pull('peer-r').converged, true);
  assert.equal(w.peers.n1.doc.root_chain.length, 1);
});

test('a joiner that is not listed by the catalogue it is given does not start', () => {
  const w = one();
  const { inv, j } = ready(w);
  j.present({ code: inv.pairing_code });
  w.peers['peer-a'].approve('join-peer-a-1', ADMIN);
  const other = new Joiner(w, { id: 'n1', kind: 'local' });
  other.invitation = inv.invitation;
  other.keyLabel = 'ik:someone-else';
  assert.equal(other.complete('peer-a').code, 'not_listed');
  assert.equal(j.complete('peer-nowhere').code, 'unreachable');
  assert.equal(j.complete('peer-a').status, 200);
  const stranger = new Joiner(w, { id: 'zz' });
  stranger.invitation = inv.invitation;
  assert.equal(stranger.complete('peer-a').code, 'join_not_pending');
});

test('more of the join, each on its own: a package kind, a pending id, the edges of the decision, a forged refresh and a forged completion', () => {
  const w = one();
  const a = w.peers['peer-a'];
  const pkg = invitationFromPackage(openPackage(makePackage({ doc: a.doc, passphrase: 'pp', id: 'p', now: 0, endpoints: [] }), 'pp', 0).package);
  const p1 = new Joiner(w, { id: 'n1' });
  p1.hello(pkg, 'peer-a');
  assert.equal(p1.present({ code: undefined, opt: { kind: 'proxy' } }).code, 'bad_kind');
  // an id a pending join names is taken, whichever invitation the second one has
  const i1 = ready(w, 'peer-a', 'n2');
  const i2 = ready(w, 'peer-a', 'n3');
  assert.equal(i1.j.present({ code: i1.inv.pairing_code }).status, 202);
  assert.equal(i2.j.present({ code: i2.inv.pairing_code, opt: { instance_id: 'n2' } }).code, 'instance_id_taken');
  // the decision is asked for through 3600 seconds and is expired after
  const w2 = one();
  const r = ready(w2);
  r.j.present({ code: r.inv.pairing_code });
  w2.advance(PARAMS.approval_window_s);
  assert.equal(r.j.complete('peer-a').code, 'approval_required');
  w2.advance(1);
  assert.equal(r.j.complete('peer-a').code, 'approval_expired');
  const w3 = one();
  const e = ready(w3);
  e.j.present({ code: e.inv.pairing_code });
  w3.advance(PARAMS.approval_window_s + 1);
  assert.equal(w3.peers['peer-a'].approve('join-peer-a-1', ADMIN).code, 'approval_expired');
  assert.equal(e.j.complete('peer-a').code, 'approval_expired');
  assert.equal(e.j.complete('peer-a').status, 410);
  // a refresh from a forging peer reads what it forges
  const w4 = two();
  w4.peers['peer-b'].forged = w4.forge('bad_signature', w4.peers['peer-b'].doc);
  assert.equal(w4.peers['peer-a'].refreshCatalogue('peer-b').reason, 'bad_signature');
  // a completion is checked against the catalogue it is given
  const w5 = one();
  const c = ready(w5);
  c.j.present({ code: c.inv.pairing_code });
  w5.peers['peer-a'].approve('join-peer-a-1', ADMIN);
  w5.peers['peer-a'].forged = w5.forge('bad_signature', w5.peers['peer-a'].doc);
  assert.equal(c.j.complete('peer-a').code, 'catalogue_rejected');
  assert.equal(w5.peers.n1, undefined);
});

test('more of the retirement, each on its own: who was a signer, what a wipe clears, the report of a removal, the last link', () => {
  // a peer is judged a signer by its own record, and a retirement is refused only when no signer would remain
  const w = new JoinWorld({ peers: { 'peer-a': { kind: 'cloud' }, 'peer-b': { kind: 'cloud', signer: false }, 'peer-c': { kind: 'cloud', signer: false } }, links: [['peer-a', 'peer-b'], ['peer-b', 'peer-c'], ['peer-a', 'peer-c']], admins: [ADMIN] });
  assert.equal(w.peers['peer-a'].wasSigner('peer-a'), true);
  assert.equal(w.peers['peer-a'].wasSigner('peer-b'), false);
  assert.deepEqual(w.peers['peer-a'].fed.value('peer', 'peer-b').approval, { by: 'creation', at: 0, action: 'create', signer: false });
  assert.equal(w.peers['peer-a'].retire('peer-a', { by: ADMIN }).status, 409);
  // with the only signer already retiring, a non-signer may still be retired by another non-signer
  const w3 = new JoinWorld({ peers: { 'peer-a': { kind: 'cloud', signer: false }, 'peer-b': { kind: 'cloud', signer: false } }, links: [['peer-a', 'peer-b']], admins: [ADMIN] });
  assert.equal(w3.peers['peer-b'].wasSigner('peer-a'), false);
  assert.equal(w3.peers['peer-b'].retire('peer-a', { by: ADMIN }).status, 201);
  const w4 = new JoinWorld({ peers: { 'peer-a': { kind: 'cloud' }, 'peer-b': { kind: 'cloud', signer: false }, 'peer-c': { kind: 'cloud', signer: false } }, links: [['peer-a', 'peer-b'], ['peer-b', 'peer-c'], ['peer-a', 'peer-c']], admins: [ADMIN] });
  w4.peers['peer-a'].fed.retire('peer-a', { by: ADMIN });
  w4.sync();
  assert.equal(w4.peers['peer-c'].wasSigner('peer-b'), false);
  assert.equal(w4.peers['peer-c'].wasSigner('peer-a'), true);
  assert.equal(w4.peers['peer-c'].retire('peer-b', { by: ADMIN }).status, 201);
  // a wipe clears the invitations, the pending joins, the sessions and the catalogue
  const w5 = two();
  const a = w5.peers['peer-a'];
  a.createInvitation({ admin: ADMIN });
  const p = ready(w5, 'peer-a', 'n1');
  p.j.present({ code: p.inv.pairing_code });
  a.issueSession('user-1');
  assert.equal(a.invites.size > 0 && a.pending.size > 0 && a.sessions.size > 0, true);
  w5.peers['peer-b'].retire('peer-a', { by: ADMIN });
  w5.peers['peer-b'].fed.finishRetirement('peer-a');
  a.pull('peer-b');
  const wp = a.wipe();
  assert.equal(wp.wiped, true);
  assert.equal(a.invites.size, 0);
  assert.equal(a.pending.size, 0);
  assert.equal(a.sessions.size, 0);
  assert.equal(a.doc, null);
  assert.equal(a.report.instance_id, 'peer-a');
  w5.sync();
  assert.equal(a.fed.log.length, 0);
  // a removal needs the root, a report that names the instance and the final sequence, and a link to spare
  const b = w5.peers['peer-b'];
  b.rootLabel = null;
  assert.equal(b.removeFromCatalogue('peer-a', { report: wp.report }).code, 'root_not_held');
  b.rootLabel = 'R1';
  const body = (o) => { const x = { instance_id: 'peer-a', final_seq: wp.report.final_seq, at: 0, ...o }; return { ...x, signature: sign('ik:peer-a', x) }; };
  assert.equal(b.removeFromCatalogue('peer-a', { report: body({ instance_id: 'peer-b' }) }).code, 'bad_report');
  assert.equal(b.removeFromCatalogue('peer-a', { report: body({ final_seq: wp.report.final_seq + 1 }) }).code, 'bad_report');
  assert.equal(b.removeFromCatalogue('peer-a', { report: body({}) }).status, 200);
  const w6 = two();
  for (let k = 1; k < PARAMS.max_chain; k++) w6.peers['peer-a'].rotateRoot();
  assert.equal(w6.peers['peer-a'].doc.root_chain.length, PARAMS.max_chain);
  w6.peers['peer-a'].retire('peer-b', { by: ADMIN });
  w6.peers['peer-a'].fed.finishRetirement('peer-b');
  w6.peers['peer-b'].pull('peer-a');
  const w6b = w6.peers['peer-b'].wipe();
  assert.equal(w6b.wiped, true);
  const before = w6.peers['peer-a'].doc;
  assert.equal(w6.peers['peer-a'].removeFromCatalogue('peer-b', { report: w6b.report }).code, 'chain_full');
  assert.equal(w6.peers['peer-a'].doc, before);
  assert.equal(w6.peers['peer-a'].removeFromCatalogue('peer-b', { owner: { by: ADMIN, action: 'revoke_retired_key' } }).code, 'chain_full');
});

test('more of the rest, each on its own: a grant, a report, the root and the instance named, a backup, a recovery and a package', () => {
  const w = two();
  const g = w.peers['peer-a'].signGrant('peer-b', 'user-1');
  assert.equal(w.peers['peer-b'].acceptGrant(g).accepted, true);
  assert.equal(w.peers['peer-b'].acceptGrant({ ...g, user: 'user-2' }).code, 'bad_possession_proof');
  assert.equal(w.peers['peer-b'].acceptGrant({ ...g, signature: 'sig:0' }).status, 401);
  // a report names the instance that signs it
  joined(w, 'peer-a', 'n1', { signer: true });
  w.peers.n1.pull('peer-a');
  const body = { instance_id: 'n2', at: 0, vector: w.peers.n1.vectorReport().vector };
  assert.equal(w.peers['peer-a'].deliverRoot('n1', { ...body, signature: sign('ik:n1', body) }).code, 'bad_report');
  // a backup is of the snapshot: a superseded event is not in it
  const w2 = one();
  for (const v of [1, 2, 3]) w2.peers['peer-a'].fed.emit({ kind: 'setting', entity: 'deployment/k', data: { scope: 'deployment', key: 'k', value: v } });
  w2.backup('peer-a', 'bk1');
  const b = w2.owner.backups.bk1;
  assert.equal(b.entries.length, w2.peers['peer-a'].fed.compacted().length);
  assert.equal(b.entries.length < w2.peers['peer-a'].fed.log.length, true);
  // a recovery from a backup keeps the count the backup held of each origin, even where the events were compacted away
  w2.fed.downSet.add('peer-a');
  w2.recover({ host: 'peer-r', kind: 'local', deployment_id: w2.depId, key: 'G', backup: 'bk1', holder: 'owner', passphrase: PASS });
  assert.equal(w2.peers['peer-r'].fed.have('peer-a'), b.vector['peer-a']);
  assert.equal(w2.peers['peer-r'].fed.value('setting', 'deployment/k').value, 3);
  // an instance the owner names that still answers is a survivor
  const w3 = two();
  w3.fed.downSet.add('peer-a');
  const r = w3.recover({ host: 'peer-r', kind: 'local', deployment_id: w3.depId, key: 'G', holder: 'owner', passphrase: PASS, known: ['peer-b'] });
  assert.equal(r.code, 'recovery_not_needed');
  assert.deepEqual(r.answering, ['peer-b']);
  // an instance the owner revoked is not used again, though no registry holds it
  const w4 = two();
  w4.fed.downSet.add('peer-a');
  w4.fed.downSet.add('peer-b');
  w4.recover({ host: 'peer-r', kind: 'local', deployment_id: w4.depId, key: 'G', holder: 'owner', passphrase: PASS, known: ['peer-a', 'peer-b'] });
  assert.equal(w4.peers['peer-r'].fed.registryState('peer-a'), undefined);
  w4.peers['peer-r'].fed.emit({ kind: 'user', entity: ADMIN, data: { roles: ['instance_admin'] } });
  const x = ready(w4, 'peer-r', 'peer-a');
  assert.equal(x.j.present({ code: x.inv.pairing_code }).code, 'instance_id_taken');
  // a package of a later catalogue sets the lowest version of the invitation made from it
  const w5 = one();
  joined(w5, 'peer-a', 'n1');
  const pk = openPackage(makePackage({ doc: w5.peers['peer-a'].doc, passphrase: 'pp', id: 'p', now: 0, endpoints: [] }), 'pp', 0).package;
  assert.equal(pk.catalogue_version, 2);
  assert.equal(invitationFromPackage(pk).min_catalogue_version, 2);
});

test('the replay refuses a wipe that leaves data behind', () => {
  const orig = JPeer.prototype.wipe;
  JPeer.prototype.wipe = function lax() { const r = orig.call(this); this.rootLabel = 'R1'; return r; };
  try {
    const c = { id: 'x-01', title: 't', rules: ['jr-retire-wipe-report'], setup: { peers: { 'peer-a': { kind: 'cloud' }, 'peer-b': { kind: 'cloud' } }, links: [['peer-a', 'peer-b']], admins: [ADMIN] }, steps: [{ do: 'retire', peer: 'peer-b', target: 'peer-a', confirmation: { by: ADMIN }, expect: { status: 201 } }, { do: 'finish', peer: 'peer-b', target: 'peer-a', expect: { status: 201 } }, { do: 'pull', peer: 'peer-a', from: 'peer-b', expect: { code: 'peer_retired' } }, { do: 'wipe', peer: 'peer-a', expect: { wiped: true } }] };
    assert.match(replayCase(c).join('\n'), /is wiped and still holds data/);
  } finally { JPeer.prototype.wipe = orig; }
});

test('the validator refuses a case that proves nothing, an unexercised rule and an unasserted refusal', () => {
  refuses((r, w) => { const f = r('cases/invitation.json'); delete f.cases[0].steps[1].expect; w('cases/invitation.json', f); }, /a step that asserts nothing/, 'a step with no expectation');
  refuses((r, w) => { const f = r('cases/invitation.json'); const c = f.cases[0]; delete c.steps[c.steps.length - 1].expect; w('cases/invitation.json', f); }, /the last step asserts nothing/, 'a case that ends without an assertion');
  refuses((r, w) => { const f = r('cases/invitation.json'); f.cases[0].rules = ['jr-nonexistent']; w('cases/invitation.json', f); }, /cites a rule that does not exist/, 'a case citing a missing rule');
  refuses((r, w) => { const f = r('cases/invitation.json'); f.cases.forEach((c) => { c.rules = c.rules.filter((x) => x !== 'jr-code-binding'); }); w('cases/invitation.json', f); const g = r('cases/proof.json'); g.cases.forEach((c) => { c.rules = c.rules.filter((x) => x !== 'jr-code-binding'); }); w('cases/proof.json', g); }, /no case exercises the rule jr-code-binding/, 'an unexercised rule');
  refuses((r, w) => { const f = r('cases/recovery.json'); f.cases = f.cases.filter((c) => c.id !== 'rec-05'); w('cases/recovery.json', f); const g = r('cases/proof.json'); g.cases.forEach((c) => c.steps.forEach((s) => { if (s.expect?.code === 'recovery_passphrase_wrong') s.expect.code = 'x'; })); w('cases/proof.json', g); }, /no case asserts the refusal recovery_passphrase_wrong/, 'an unasserted refusal');
  refuses((r, w) => { const f = r('cases/invitation.json'); f.cases[0].steps[0] = { do: 'wander' }; w('cases/invitation.json', f); }, /(unknown step|must be equal to one of)/, 'an unknown verb');
  refuses((r, w) => { const f = r('cases/invitation.json'); f.cases[1].steps.find((s) => s.expect?.code === 'code_expired').expect.code = 'code_used'; w('cases/invitation.json', f); }, /expected .*code_used/, 'a wrong expectation');
  refuses((r, w) => { const f = r('cases/invitation.json'); f.cases[1].id = f.cases[0].id; w('cases/invitation.json', f); }, /id repeats/, 'a repeated id');
  refuses((r, w) => { const f = r('cases/invitation.json'); f.contract = 'mecon-join-recovery/9.9.9'; w('cases/invitation.json', f); }, /is not 1.0.0-draft.2/, 'another contract version');
  refuses((r, w) => { const f = r('cases/recovery.json'); f.cases = f.cases.slice(0, 2); w('cases/recovery.json', f); }, /no case exercises the rule|no case asserts the refusal/, 'cases removed');
  const two25 = withCopy((r, w) => { const files = ['invitation', 'proof', 'approval', 'continuity', 'retire', 'devices']; for (const n of files) { const f = r(`cases/${n}.json`); f.cases = f.cases.slice(0, 1); w(`cases/${n}.json`, f); } });
  assert.match(two25.messages, /only \d+ cases; the contract needs at least 25/);
});

test('the validator refuses a profile that differs from the reference, an open choice that is not drafted conservatively, and a README that lacks one', () => {
  refuses((r, w) => { const p = r('profile.json'); p.parameters.code_ttl_s = 901; w('profile.json', p); }, /parameters differ from the reference/, 'a parameter');
  refuses((r, w) => { const p = r('profile.json'); p.refusals = p.refusals.slice(1); w('profile.json', p); }, /refusals differ from the reference/, 'a refusal list');
  refuses((r, w) => { const p = r('profile.json'); p.code.alphabet = p.code.alphabet.split('').reverse().join(''); w('profile.json', p); }, /code alphabet differs/, 'the alphabet');
  refuses((r, w) => { const p = r('profile.json'); p.code.pattern = '^x$'; w('profile.json', p); }, /code pattern differs/, 'the pattern');
  refuses((r, w) => { const p = r('profile.json'); p.instance_kinds = ['cloud']; w('profile.json', p); }, /instance kinds differ/, 'the kinds');
  refuses((r, w) => { const p = r('profile.json'); p.actions.approve = 'approve'; w('profile.json', p); }, /actions differ/, 'the actions');
  refuses((r, w) => { const p = r('profile.json'); p.moves[0].retire = []; w('profile.json', p); }, /moves differ/, 'a move');
  refuses((r, w) => { const p = r('profile.json'); p.version = '2.0.0'; w('profile.json', p); }, /version 2.0.0 is not/, 'the version');
  refuses((r, w) => { const p = r('profile.json'); p.rules.push({ ...p.rules[0] }); w('profile.json', p); }, /rule id repeats/, 'a repeated rule');
  refuses((r, w) => { const p = r('profile.json'); p.decisions[0].rules = ['jr-nope']; w('profile.json', p); }, /decision .* cites a rule that does not exist/, 'a decision citing nothing');
  refuses((r, w) => { const p = r('profile.json'); p.decided[0].rules = ['jr-nope']; w('profile.json', p); }, /decided .* cites a rule that does not exist/, 'a decided entry citing nothing');
  refuses((r, w) => { const p = r('profile.json'); p.builds_on.federation = 'nowhere/v1'; w('profile.json', p); }, /is not a contract directory/, 'a contract that is not there');
  // an open choice, which the contract has none of now, is still checked: one is added to the profile and the README here
  const OC = { id: 'ch-extra', question: 'Which of the three?', options: ['First option', 'Second option', 'Third option'], recommendation: 'First option', drafted_as: 'First option', rules: ['jr-code-ttl'] };
  const withOpen = (mod = {}, readme = (t) => t) => (r, w, dir) => {
    const p = r('profile.json');
    const oc = { ...OC, ...mod };
    p.open_choices.push(oc);
    w('profile.json', p);
    const text = `\n\`${OC.id}\` ${OC.question} ${OC.options.join(' ')} Choices queued for the owner.\n`;
    writeFileSync(join(dir, 'README.md'), readme(`${readFileSync(join(dir, 'README.md'), 'utf8')}${text}`));
  };
  assert.equal(withCopy(withOpen()).failures, 0, withCopy(withOpen()).messages);
  refuses(withOpen({ options: ['First option'], recommendation: 'First option', drafted_as: 'First option' }), /does not match profile.schema.json/, 'one option');
  refuses(withOpen({ recommendation: 'Something else' }), /the recommendation is not one of the options/, 'a recommendation that is no option');
  refuses(withOpen({ drafted_as: 'Second option' }), /not drafted to the most conservative option/, 'a draft that is not the first option');
  refuses(withOpen({ drafted_as: 'Something else' }), /is not drafted to one of the options/, 'a draft that is no option');
  refuses(withOpen({ rules: ['jr-nope'] }), /open choice .* cites a rule that does not exist/, 'an open choice citing nothing');
  refuses(withOpen({}, (t) => t.replace(OC.question, 'x')), /does not state the open choice/, 'an open choice missing from the README');
  refuses(withOpen({}, (t) => t.replaceAll('Third option', 'x')), /does not list every option/, 'an option missing from the README');
  refuses(withOpen({}, (t) => t.replaceAll(`\`${OC.id}\``, 'x')), /does not name the open choice/, 'an open choice id missing');
  refuses(withOpen({}, (t) => t.replaceAll('queued for the owner', 'waiting')), /does not say that the open choices are queued/, 'no queued statement');
  refuses((r, w, dir) => { const t = readFileSync(join(dir, 'README.md'), 'utf8'); writeFileSync(join(dir, 'README.md'), t.replace('## Open choices for the owner', '## Questions')); }, /no "Open choices for the owner" section/, 'no open-choices section');
  refuses((r, w, dir) => { const p = r('profile.json'); const t = readFileSync(join(dir, 'README.md'), 'utf8'); writeFileSync(join(dir, 'README.md'), t.replaceAll(`\`${p.rules[0].id}\``, 'x')); }, /does not state the rule/, 'a rule missing from the README');
  refuses((r, w, dir) => { const p = r('profile.json'); const t = readFileSync(join(dir, 'README.md'), 'utf8'); writeFileSync(join(dir, 'README.md'), t.replaceAll(`\`${p.decisions[0].id}\``, 'x')); }, /does not state the decision/, 'a decision missing from the README');
  refuses((r, w, dir) => { const t = readFileSync(join(dir, 'README.md'), 'utf8'); writeFileSync(join(dir, 'README.md'), t.replaceAll('`unreachable`', 'x')); }, /does not state the refusal unreachable/, 'a refusal missing from the README');
  refuses((r, w, dir) => { const t = readFileSync(join(dir, 'README.md'), 'utf8'); writeFileSync(join(dir, 'README.md'), t.replaceAll('`schemas/package.schema.json`', 'x')); }, /README.md does not reference schemas\/package.schema.json/, 'a file missing from the README');
  refuses((r, w, dir) => { const p = r('profile.json'); const t = readFileSync(join(dir, 'README.md'), 'utf8'); writeFileSync(join(dir, 'README.md'), t.replaceAll(p.decided[0].answer, 'x')); }, /does not state the decision ch-signers with its answer/, 'a decided answer missing');
  refuses((r, w) => { const p = r('profile.json'); delete p.rules; w('profile.json', p); }, /does not match profile.schema.json/, 'a profile that breaks its schema');
});

test('the validator refuses a document the schema must refuse, and a golden document that does not match', () => {
  refuses((r, w) => { const e = r('fixtures/examples.json'); e.invalid.invitation_carrying_the_code.doc = e.golden.invitation; w('fixtures/examples.json', e); }, /schema must refuse invitation_carrying_the_code/, 'a valid document listed as invalid');
  refuses((r, w) => { const e = r('fixtures/examples.json'); e.golden.present.kind = 'proxy'; w('fixtures/examples.json', e); }, /golden present does not match/, 'a golden document that fails');
  refuses((r, w) => { const e = r('fixtures/examples.json'); delete e.golden.backup; w('fixtures/examples.json', e); }, /no golden backup/, 'a missing golden');
  refuses((r, w) => { const e = r('fixtures/examples.json'); e.golden.extra = {}; w('fixtures/examples.json', e); }, /no schema for the golden document extra/, 'a golden with no schema');
  refuses((r, w) => { const e = r('fixtures/examples.json'); e.invalid.x = { schema: 'nowhere', doc: {} }; w('fixtures/examples.json', e); }, /names no schema/, 'an invalid document with no schema');
});

test('the validator refuses a host name or an address that is not reserved, an issue number, a private name and a token', () => {
  const poison = (text) => (r, w, dir) => { writeFileSync(join(dir, 'README.md'), `${readFileSync(join(dir, 'README.md'), 'utf8')}\n${text}\n`); void r; void w; };
  refuses(poison('See www.realsite.com for more.'), /host name that is not reserved: www.realsite.com/, 'a real host name');
  refuses(poison('Also host.example.net.'), /not reserved: host.example.net/, 'a look-alike domain');
  refuses(poison(`Tracked as #${'12'}3 elsewhere.`), /issue-style number/, 'an issue number');
  refuses(poison('Authorization: Bearer abcdefghijkl'), /literal token/, 'a literal token');
  const j = (...parts) => parts.join('');
  for (const name of [j('the mecon', '.cloud host'), j('a board called v3', 'test'), j('the os', 'lo gateway'), j('a path /Us', 'ers/someone/x'), j('the F', '2 host'), j('net', 'cup'), j('dei', 'mos'), j('hoe', 'jriis'), j('e', 'dc'), j('aar', 'hus'), j('no', 'madic'), j('bil', 'bo'), j('wio', 'test'), j('v4', 'test')]) refuses(poison(name), /private name/, name);
  refuses((r, w) => { const p = r('profile.json'); p.status += ' See www.realsite.com'; w('profile.json', p); }, /profile.json: contains a host name/, 'the profile');
  refuses((r, w) => { const f = r('cases/invitation.json'); f.cases[0].title += ' See www.realsite.com'; w('cases/invitation.json', f); }, /cases\/invitation.json: contains a host name/, 'a case file');
  refuses((r, w) => { const e = r('fixtures/examples.json'); e.note += ' See www.realsite.com'; w('fixtures/examples.json', e); }, /fixtures\/examples.json: contains a host name/, 'the examples');
  const fine = withCopy(poison('Fine: a.example.org, b.test, c.invalid, d.example, 1.0.0-draft.1 and Bearer <token>.'));
  assert.equal(fine.failures, 0, fine.messages);
});

test('the replay refuses what it should: a wrong expectation, a code that leaks into a log, a Proxy for a cloud instance, a wiped peer that holds data', () => {
  const base = { id: 'x-01', title: 't', rules: ['jr-code-ttl'], setup: { peers: { 'peer-a': { kind: 'cloud' } }, links: [], admins: [ADMIN] }, steps: [{ do: 'invite', peer: 'peer-a', admin: ADMIN, kind: 'local', as: 'i', expect: { status: 201 } }] };
  assert.deepEqual(replayCase(base), []);
  assert.match(replayCase({ ...base, steps: [{ ...base.steps[0], expect: { status: 400 } }] })[0], /expected/);
  assert.match(replayCase({ ...base, steps: [{ ...base.steps[0], expect: undefined }, { do: 'advance', seconds: 1 }] })[0], /a step that asserts nothing|the last step asserts nothing/);
  assert.match(replayCase({ ...base, steps: [{ do: 'nothing', expect: { a: 1 } }] })[0], /unknown step/);
  // the code in a log
  const leak = { ...base, steps: [base.steps[0], { do: 'emit', peer: 'peer-a', kind: 'setting', entity: 'deployment/leak', data: { scope: 'deployment', key: 'leak', value: 'PLACEHOLDER' }, expect: { status: 201 } }] };
  const w = new JoinWorld(leak.setup);
  const code = w.peers['peer-a'].createInvitation({ admin: ADMIN }).pairing_code;
  leak.steps[1].data.value = code;
  assert.match(replayCase(leak).join('\n'), /pairing code .* is in the log/);
  assert.match(replayCase({ ...base, steps: [{ do: 'emit', peer: 'peer-a', kind: 'setting', entity: 'e', data: { scope: 'deployment', key: 'k', value: 'secret_label' }, expect: { status: 201 } }] }).join('\n'), /sealed root key is in the log/);
  // a wiped peer that is still holding data
  const tw = { ...base, setup: { peers: { 'peer-a': { kind: 'cloud' }, 'peer-b': { kind: 'cloud' } }, links: [['peer-a', 'peer-b']], admins: [ADMIN] }, steps: [{ do: 'retire', peer: 'peer-b', target: 'peer-a', confirmation: { by: ADMIN }, expect: { status: 201 } }, { do: 'finish', peer: 'peer-b', target: 'peer-a', expect: { status: 201 } }, { do: 'pull', peer: 'peer-a', from: 'peer-b', expect: { code: 'peer_retired' } }, { do: 'wipe', peer: 'peer-a', expect: { wiped: true } }] };
  assert.deepEqual(replayCase(tw), []);
});

test('the invariants are checked after every step: a Proxy for a cloud instance is caught', () => {
  const orig = JPeer.prototype.registerProxy;
  JPeer.prototype.registerProxy = function lax(spec) { const r = this.publish({ add: [{ id: spec.instance, kind: 'proxy', endpoint: 'ep-proxy-x-1', origin: `https://${spec.host}` }] }); return { status: 200, version: r.version, endpoints: r.endpoints.length }; };
  try {
    const c = { id: 'x-01', title: 't', rules: ['jr-proxy'], setup: { peers: { 'peer-a': { kind: 'cloud' } }, links: [], admins: [ADMIN] }, steps: [{ do: 'register_proxy', peer: 'peer-a', admin: ADMIN, instance: 'peer-a', host: 'p.example.org', expect: { status: 200 } }] };
    assert.match(replayCase(c).join('\n'), /lists a Proxy for an instance that is not a Local Backend/);
  } finally { JPeer.prototype.registerProxy = orig; }
});

test('the committed generated files are what the generators produce', () => {
  const r = spawnSync('node', ['scripts/gen-join-recovery.mjs', '--check'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr + r.stdout);
});

test('the generator check names a file that differs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jr-gen-'));
  try {
    cpSync('.', dir, { recursive: true, filter: (s) => !s.includes('node_modules') && !s.includes('.git') });
    const f = join(dir, 'join-recovery/v1/cases/retire.json');
    writeFileSync(f, JSON.stringify(JSON.parse(readFileSync(f, 'utf8'))));
    const r = spawnSync('node', ['scripts/gen-join-recovery.mjs', '--check'], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /differ from the committed ones: .*cases\/retire.json/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the case files are what the generator writes, and each group is the file it is named for', () => {
  for (const g of ['invitation', 'proof', 'approval', 'continuity', 'retire', 'recovery', 'devices']) {
    const f = doc(g);
    assert.equal(f.group, g);
    assert.equal(f.synthetic, true);
    assert.equal(f.contract, 'mecon-join-recovery/1.0.0-draft.2');
    for (const c of f.cases) assert.match(c.id, /^[a-z]+-[0-9]{2}$/);
  }
  assert.deepEqual([doc('invitation'), doc('proof'), doc('approval'), doc('continuity'), doc('retire'), doc('recovery'), doc('devices')].map((f) => f.cases.length), [8, 6, 14, 8, 5, 13, 8]);
});

test('an approval is bound to the key: the fingerprint is the first 64 bits of the SHA-256 of the key, and a leaked code buys nothing', () => {
  const key = pub('ik:real');
  const expect = createHash('sha256').update(Buffer.from(key, 'base64url')).digest('hex').slice(0, 16).toUpperCase();
  const fp = fingerprintOf(key);
  assert.equal(fp.replaceAll('-', ''), expect);
  assert.match(fp, FINGERPRINT_PATTERN);
  assert.equal(fp.split('-').length, 4);
  assert.notEqual(fingerprintOf(pub('ik:other')), fp);
  assert.equal(new Joiner(one(), { id: 'real' }).fingerprint(), fp);
  const w = one();
  const a = w.peers['peer-a'];
  const inv = a.createInvitation({ admin: ADMIN });
  const attacker = new Joiner(w, { id: 'attacker' });
  attacker.hello(inv.invitation, 'peer-a');
  const shown = attacker.present({ code: inv.pairing_code });
  assert.equal(shown.fingerprint, attacker.fingerprint());
  const real = new Joiner(w, { id: 'real' });
  real.hello(inv.invitation, 'peer-a');
  assert.equal(real.present({ code: inv.pairing_code }).code, 'code_used');
  assert.equal(approveRaw.call(a, 'join-peer-a-1', ADMIN, {}).code, 'fingerprint_required');
  assert.equal(approveRaw.call(a, 'join-peer-a-1', ADMIN, { fingerprint: '' }).code, 'fingerprint_required');
  assert.equal(a.pending.get('join-peer-a-1').state, 'pending');
  const bad = approveRaw.call(a, 'join-peer-a-1', ADMIN, { fingerprint: real.fingerprint() });
  assert.deepEqual([bad.status, bad.code], [403, 'fingerprint_mismatch']);
  assert.equal(a.pending.get('join-peer-a-1').state, 'rejected');
  assert.equal(a.doc.version, 1);
  assert.equal(approveRaw.call(a, 'join-peer-a-1', ADMIN, { fingerprint: attacker.fingerprint() }).code, 'join_not_pending');
  // the right fingerprint, written as the administrator might type it
  const w2 = one();
  const r = ready(w2);
  r.j.present({ code: r.inv.pairing_code });
  const typed = r.j.fingerprint().toLowerCase().replaceAll('-', ' ');
  assert.equal(approveRaw.call(w2.peers['peer-a'], 'join-peer-a-1', ADMIN, { fingerprint: typed }).status, 200);
  assert.equal(w2.peers['peer-a'].fed.value('peer', 'n1').approval.fingerprint, r.j.fingerprint());
  // one character off is a mismatch
  const w3 = one();
  const q = ready(w3);
  q.j.present({ code: q.inv.pairing_code });
  const off = q.j.fingerprint().replace(/.$/, (c) => (c === '0' ? '1' : '0'));
  assert.equal(approveRaw.call(w3.peers['peer-a'], 'join-peer-a-1', ADMIN, { fingerprint: off }).code, 'fingerprint_mismatch');
  // a package join is bound the same way
  const w4 = one();
  const pk = invitationFromPackage(openPackage(makePackage({ doc: w4.peers['peer-a'].doc, passphrase: 'pp', id: 'p', now: 0, endpoints: [] }), 'pp', 0).package);
  const a1 = new Joiner(w4, { id: 'n1' });
  a1.hello(pk, 'peer-a');
  a1.present({ code: undefined });
  assert.equal(approveRaw.call(w4.peers['peer-a'], 'join-peer-a-1', ADMIN, { fingerprint: fingerprintOf(pub('ik:n9')) }).code, 'fingerprint_mismatch');
});

test('a hello is limited to 20 in a minute for one source', () => {
  const w = one();
  const a = w.peers['peer-a'];
  const inv = a.createInvitation({ admin: ADMIN }).invitation;
  const hello = (source) => a.serveHello({ deployment_id: w.depId, nonce: 'n', audience: 'x', source });
  for (let k = 0; k < PARAMS.hello_per_min; k++) assert.equal(hello('s1').status, 200);
  const r = hello('s1');
  assert.deepEqual([r.status, r.code], [429, 'rate_limited']);
  assert.equal(hello('s2').status, 200);
  assert.equal(a.serveHello({ deployment_id: w.depId, nonce: 'n', audience: 's3' }).status, 200);
  w.advance(59);
  assert.equal(hello('s1').code, 'rate_limited');
  w.advance(1);
  assert.equal(hello('s1').status, 200);
  void inv;
  const j = new Joiner(w, { id: 'n1' });
  for (let k = 0; k < PARAMS.hello_per_min; k++) j.hello(inv, 'peer-a', { source: 'z' });
  assert.equal(j.hello(inv, 'peer-a', { source: 'z' }).code, 'rate_limited');
  assert.equal(j.hello(inv, 'peer-a').status, 200);
});

test('a recovered catalogue is numbered 2^20 above the backup or at the floor, and carries a marker the genesis key signed', () => {
  assert.equal(STEP, 2 ** 20);
  const mk = (extra = {}) => {
    const w = two();
    w.backup('peer-a', 'bk1');
    w.fed.downSet.add('peer-a');
    w.fed.downSet.add('peer-b');
    const r = w.recover({ host: 'peer-r', kind: 'local', deployment_id: w.depId, key: 'G', backup: 'bk1', holder: 'owner', passphrase: PASS, ...extra });
    return { w, r, d: w.peers['peer-r']?.doc };
  };
  assert.equal(mk().r.catalogue_version, STEP + 1);
  assert.equal(mk({ floor: 5 }).r.catalogue_version, STEP + 1);
  assert.equal(mk({ floor: STEP + 1 }).r.catalogue_version, STEP + 1);
  assert.equal(mk({ floor: STEP + 2 }).r.catalogue_version, STEP + 2);
  assert.equal(mk({ floor: 3000000 }).d.version, 3000000);
  const { d, w } = mk();
  assert.equal(d.recovery.at, 0);
  assert.equal(d.recovery.record.version, d.version);
  assert.equal(d.recovery.record.root_key, d.root_key);
  assert.equal(d.recovery.record.root_key, d.root_chain[0].to);
  assert.equal(verifySig(d.genesis_key, { deployment_id: d.deployment_id, root_key: d.root_key, version: d.version, at: 0 }, d.recovery.record.signature), true);
  assert.equal(recoveryMarkerOk(d), true);
  assert.equal(recoveryMarkerOk({ ...d, recovery: undefined }), true);
  assert.equal(recoveryMarkerOk({ ...d, recovery: { ...d.recovery, at: 1 } }), false);
  assert.equal(recoveryMarkerOk({ ...d, recovery: { ...d.recovery, record: { ...d.recovery.record, root_key: pub('R9') } } }), false);
  assert.equal(recoveryMarkerOk({ ...d, version: d.version - 1 }), false);
  assert.equal(recoveryMarkerOk({ ...d, recovery: { at: 0 } }), false);
  assert.equal(recoveryMarkerOk({ ...d, recovery: { ...d.recovery, at: 'x' } }), false);
  assert.equal(recoveryMarkerOk({ ...d, root_chain: [{ ...d.root_chain[0], to: pub('R9') }] }), false);
  assert.equal(deploymentIdOf(d.genesis_key), d.deployment_id);
  // the marker stays when the catalogue changes
  const p = w.peers['peer-r'];
  p.registerProxy({ admin: ADMIN, instance: 'peer-r', host: 'p.example.org' });
  assert.deepEqual(p.doc.recovery, d.recovery);
  p.rotateRoot();
  assert.deepEqual(p.doc.recovery, d.recovery);
  assert.equal(recoveryMarkerOk(p.doc), true);
});

test('a client with no root prefers a verified recovery over any version, and drops a catalogue whose marker or checks fail', () => {
  const w = two();
  w.backup('peer-a', 'bk1');
  w.fed.downSet.add('peer-a');
  w.fed.downSet.add('peer-b');
  w.recover({ host: 'peer-r', kind: 'local', deployment_id: w.depId, key: 'G', backup: 'bk1', holder: 'owner', passphrase: PASS });
  w.fed.downSet.clear();
  const ctx = { deployment_id: w.depId, now: 0 };
  const cand = (id) => ({ id, doc: w.peers[id].forged?.doc ?? w.peers[id].doc });
  assert.deepEqual(chooseCatalogue([cand('peer-a'), cand('peer-b')], ctx), { chosen: 'peer-a', reason: 'highest_version', dropped: [] });
  assert.equal(chooseCatalogue([cand('peer-a'), cand('peer-r')], ctx).chosen, 'peer-r');
  w.peers['peer-a'].forged = w.forge('newer_old', w.peers['peer-a'].doc);
  assert.equal(w.peers['peer-a'].forged.doc.version, 5000000);
  const c = chooseCatalogue([cand('peer-a'), cand('peer-r')], ctx);
  assert.deepEqual([c.chosen, c.reason, c.dropped], ['peer-r', 'recovery_marker', []]);
  assert.equal(chooseCatalogue([cand('peer-a')], ctx).chosen, 'peer-a');
  assert.equal(chooseCatalogue([], ctx).chosen, null);
  // a later recovery beats an earlier one
  const later = { id: 'x', doc: { ...w.peers['peer-r'].doc } };
  const e = { ...later.doc, recovery: { ...later.doc.recovery, at: 5 }, version: later.doc.version };
  assert.equal(recoveryMarkerOk(e), false);
  const pa = w.peers['peer-r'].doc;
  const higher = buildCatalogue({ depId: w.depId, genesisLabel: 'G', rootLabel: 'RC3', chain: pa.root_chain, version: pa.version + 10, now: 0, endpoints: [{ id: 'peer-r', kind: 'local' }], recovery: pa.recovery });
  assert.equal(chooseCatalogue([{ id: 'r', doc: pa }, { id: 'h', doc: higher }], ctx).chosen, 'h');
  assert.equal(chooseCatalogue([{ id: 'h', doc: higher }, { id: 'r', doc: pa }], ctx).chosen, 'h');
  // of two recoveries the later wins, whatever the versions
  const rec = (root, at, version) => buildCatalogue({ depId: w.depId, genesisLabel: 'G', rootLabel: root, chain: [link('G', root)], version, now: at, endpoints: [{ id: 'peer-r', kind: 'local' }], recovery: { at, record: { root_key: pub(root), version, signature: sign('G', { deployment_id: w.depId, root_key: pub(root), version, at }) } } });
  const early = { id: 'early', doc: rec('RC7', 1, 9000000) };
  const late = { id: 'late', doc: rec('RC8', 5, 2000000) };
  assert.equal(recoveryMarkerOk(early.doc) && recoveryMarkerOk(late.doc), true);
  assert.equal(chooseCatalogue([early, late], ctx).chosen, 'late');
  assert.equal(chooseCatalogue([late, early], ctx).chosen, 'late');
  // a marker that does not verify, or a document that fails the checks, is dropped
  w.peers['peer-r'].forged = w.forge('bad_marker', w.peers['peer-r'].doc);
  const bad = chooseCatalogue([cand('peer-r')], ctx);
  assert.deepEqual([bad.chosen, bad.reason, bad.dropped], [null, 'none', [{ id: 'peer-r', reason: 'bad_recovery_marker' }]]);
  w.peers['peer-r'].forged = w.forge('bad_signature', w.peers['peer-r'].doc);
  assert.equal(chooseCatalogue([cand('peer-r')], ctx).dropped[0].reason, 'bad_signature');
  w.peers['peer-r'].forged = null;
  const inv = w.peers['peer-r'].createInvitation({ admin: ADMIN }).invitation;
  w.peers['peer-r'].forged = w.forge('bad_marker', w.peers['peer-r'].doc);
  const j = new Joiner(w, { id: 'n1' });
  const h = j.hello(inv, 'peer-r');
  assert.deepEqual([h.code, h.reason, j.codeSentTo.length], ['catalogue_rejected', 'bad_recovery_marker', 0]);
});

// ---- the devices' authority: the root key is the firmware's Deployment authority key ----
const setOf = (p) => JSON.parse(p.auth.authority_set);
const provisioned = (w, at = 'peer-a', id = 'd1') => { const d = new Device(id); assert.equal(w.peers[at].provisionDevice(d).status, 200); return d; };
const retireAndRemove = (w, by, target) => {
  assert.equal(w.peers[by].retire(target, { by: ADMIN }).status, 201);
  assert.equal(w.peers[by].fed.finishRetirement(target).status, 201);
  w.peers[target].pull(by);
  const wiped = w.peers[target].wipe();
  assert.equal(wiped.wiped, true);
  return w.peers[by].removeFromCatalogue(target, { report: wiped.report });
};

test('the ids map onto the firmware\'s: the Deployment id\'s digits, keys in hex, a manager id from the instance key that begins with its fingerprint', () => {
  const w = two();
  const a = w.peers['peer-a'];
  assert.equal(fwDeploymentId(w.depId), w.depId.slice(4));
  assert.match(fwDeploymentId(w.depId), /^[0-9a-f]{32}$/);
  assert.equal(fwDeploymentId(w.depId), createHash('sha256').update(Buffer.from(pub('G'), 'base64url')).digest('hex').slice(0, 32));
  assert.equal(hexOf(pub('R1')), Buffer.from(pub('R1'), 'base64url').toString('hex'));
  assert.match(hexOf(pub('R1')), /^[0-9a-f]{64}$/);
  const k = pub('ik:peer-a');
  assert.equal(managerIdOf(k), createHash('sha256').update(Buffer.from(k, 'base64url')).digest('hex').slice(0, 32));
  assert.equal(managerIdOf(k).slice(0, 16).toUpperCase(), fingerprintOf(k).replace(/-/g, ''));
  assert.notEqual(managerIdOf(pub('ik:peer-b')), managerIdOf(k));
  const s = setOf(a);
  assert.deepEqual(Object.keys(s), ['v', 'deployment_id', 'authority_epoch', 'authority_revision', 'issued_at', 'members', 'revoked']);
  assert.equal(s.v, 1);
  assert.equal(s.deployment_id, fwDeploymentId(w.depId));
  assert.equal(s.authority_epoch, 1);
  assert.equal(s.authority_revision, 1);
  assert.deepEqual(s.members.map((m) => Object.keys(m)), [['instance_id', 'public_key', 'admitted_revision'], ['instance_id', 'public_key', 'admitted_revision']]);
  assert.deepEqual(s.members.map((m) => m.instance_id).sort(), [managerIdOf(pub('ik:peer-a')), managerIdOf(pub('ik:peer-b'))].sort());
  assert.deepEqual(s.members.map((m) => m.public_key).sort(), [hexOf(pub('ik:peer-a')), hexOf(pub('ik:peer-b'))].sort());
  assert.deepEqual(s.members.map((m) => m.admitted_revision), [1, 1]);
  assert.deepEqual(s.revoked, []);
  assert.equal(a.auth.authority_epoch, 1);
  assert.equal(a.auth.authority_revision, 1);
  assert.deepEqual(a.auth.statements, []);
  assert.deepEqual(a.auth.revocation_register, []);
  // the set is signed by the root over its own domain, and the root is the DAK a device is given
  assert.equal(verifyDomain(a.doc.root_key, DOMAINS.authset, a.auth.authority_set, a.auth.authority_set_sig), true);
  assert.equal(verifyDomain(a.doc.root_key, DOMAINS.dakrot, a.auth.authority_set, a.auth.authority_set_sig), false);
  assert.equal(verifyDomain(pub('ik:peer-a'), DOMAINS.authset, a.auth.authority_set, a.auth.authority_set_sig), false);
  const v = a.authorityView();
  assert.equal(v.set_signed_by_root, true);
  assert.equal(v.deployment_id_is_the_id, true);
  assert.equal(v.member_ids_from_keys, true);
  assert.equal(v.domains_disjoint, true);
  assert.equal(new JPeer(w, 'x', 'cloud').authorityView().held, false);
});

test('the firmware domains are disjoint from everything else the keys sign: a domain, 0x00, then the text', () => {
  assert.equal(signedBytes('MECON-AUTHSET-v1', '{"v":1}'), 'MECON-AUTHSET-v1\u0000{"v":1}');
  for (const d of Object.values(DOMAINS)) { assert.match(d, /^MECON-/); assert.notEqual(d[0], '{'); }
  const w = one();
  const a = w.peers['peer-a'];
  a.rotateRoot();
  const v = a.authorityView();
  assert.equal(v.domains_disjoint, true);
  // a signature over a set's text without its domain, or under the statement's, does not verify as a set
  assert.equal(verifyDomain(a.doc.root_key, DOMAINS.authset, a.auth.authority_set, sign(a.rootLabel, a.auth.authority_set)), false);
  assert.equal(verifyDomain(a.doc.root_key, DOMAINS.authset, a.auth.authority_set, signDomain(a.rootLabel, DOMAINS.dakrot, a.auth.authority_set)), false);
  assert.equal(signDomain('R1', DOMAINS.authset, 'x'), sign('R1', 'MECON-AUTHSET-v1\u0000x'));
  // a view whose statement lies about its domain is caught
  a.auth.statements[0].sig = signDomain('R1', DOMAINS.authset, a.auth.statements[0].rotation);
  assert.equal(a.authorityView().statements_chain_ok, false);
});

test('a device is provisioned by cable with the set a peer holds, by a peer that holds no root, and an update brings it to a join', () => {
  const w = two({ peers: { 'peer-a': { kind: 'cloud' }, 'peer-b': { kind: 'local', signer: false } } });
  const b = w.peers['peer-b'];
  assert.equal(b.canSign(), false);
  const d = new Device('d1');
  const p = b.provisionDevice(d);
  assert.deepEqual(p, { status: 200, device_status: 'ok' });
  assert.equal(d.record.dak, hexOf(w.peers['peer-a'].doc.root_key));
  assert.equal(d.record.deployment_id, fwDeploymentId(w.depId));
  assert.equal(d.record.epoch, 1);
  assert.equal(d.record.revision, 1);
  assert.equal(d.check(managerIdOf(pub('ik:peer-b'))), 'accepted');
  assert.equal(d.check(managerIdOf(pub('ik:n1'))), 'unknown_issuer');
  assert.deepEqual(b.provisionDevice(d), { status: 409, device_status: 'refused', device_error: 'unauthenticated' });
  assert.equal(new Device('x').provision({}, 'ble').error, 'unauthenticated');
  joined(w, 'peer-a', 'n1');
  const a = w.peers['peer-a'];
  const s = setOf(a);
  assert.equal(s.authority_revision, 2);
  assert.equal(s.authority_revision, a.doc.version);
  assert.equal(s.authority_epoch, 1);
  assert.equal(s.members.find((m) => m.instance_id === managerIdOf(pub('ik:n1'))).admitted_revision, 2);
  assert.equal(s.members.find((m) => m.instance_id === managerIdOf(pub('ik:peer-a'))).admitted_revision, 1);
  assert.equal(w.peers.n1.auth.authority_set, a.auth.authority_set);
  const u = a.updateDevice(d);
  assert.deepEqual(u, { status: 200, statements_sent: 0, device_status: 'ok' });
  assert.equal(d.check(managerIdOf(pub('ik:n1'))), 'accepted');
  assert.deepEqual(a.updateDevice(d), { status: 200, statements_sent: 0, device_status: 'ok', duplicate: true });
  // a peer that has not refreshed sends what it holds, which the device has already passed
  assert.equal(b.updateDevice(d).device_error, 'stale_revision');
  assert.equal(b.refreshCatalogue('peer-a').status, 200);
  assert.equal(b.auth.authority_revision, 2);
  // a device never provisioned, or of another Deployment, is not updated
  assert.deepEqual(a.updateDevice(new Device('d2')), { status: 409, code: 'device_needs_cable' });
  const other = new JoinWorld({ peers: { 'peer-x': { kind: 'cloud' } }, links: [], genesis: 'G-other', admins: [ADMIN] });
  const foreign = provisioned(other, 'peer-x', 'd3');
  assert.equal(a.updateDevice(foreign).code, 'foreign_deployment');
  w.fed.downSet.add('peer-a');
  assert.equal(a.updateDevice(d).code, 'unreachable');
  assert.equal(a.provisionDevice(new Device('d4')).code, 'unreachable');
});

test('a Proxy address makes no new set, and a peer takes a set in with its catalogue only when the root of that catalogue signed it', () => {
  const w = new JoinWorld({ peers: { 'peer-a': { kind: 'local' }, 'peer-b': { kind: 'cloud' } }, links: [['peer-a', 'peer-b']], admins: [ADMIN] });
  const a = w.peers['peer-a'];
  const before = a.auth.authority_set;
  assert.equal(a.registerProxy({ admin: ADMIN, instance: 'peer-a', host: 'p.example.org' }).status, 200);
  assert.equal(a.doc.version, 2);
  assert.equal(a.auth.authority_set, before);
  assert.equal(a.auth.authority_revision, 1);
  assert.equal(setOf(a).members.length, 2);
  const b = w.peers['peer-b'];
  a.auth = { ...a.auth, authority_set_sig: 'sig:forged' };
  assert.equal(b.refreshCatalogue('peer-a').status, 200);
  assert.equal(b.auth.authority_set_sig, w.peers['peer-b'].auth.authority_set_sig);
  assert.notEqual(b.auth.authority_set_sig, 'sig:forged');
});

test('approval refuses a manager id whose first six bytes are a member\'s, and a key the Deployment once revoked', () => {
  const w = two();
  const a = w.peers['peer-a'];
  const { j, inv } = ready(w, 'peer-a', 'n1');
  w.grind.set(pub('ik:n1'), managerIdOf(pub('ik:peer-b')).slice(0, 12) + managerIdOf(pub('ik:n1')).slice(12));
  j.present({ code: inv.pairing_code });
  const rec = [...a.pending.values()][0];
  assert.deepEqual(a.approve(rec.join_id, ADMIN), { status: 409, code: 'manager_id_collision' });
  assert.equal(a.doc.version, 1);
  assert.equal(a.auth.authority_revision, 1);
  assert.equal(rec.state, 'pending');
  // a collision on five bytes is no collision
  w.grind.set(pub('ik:n1'), managerIdOf(pub('ik:peer-b')).slice(0, 10) + managerIdOf(pub('ik:n1')).slice(10));
  assert.equal(a.approve(rec.join_id, ADMIN).status, 200);
  // a key whose manager id is in the register is refused, though no catalogue lists it
  const w2 = new JoinWorld({ peers: { 'peer-a': { kind: 'cloud' } }, links: [], admins: [ADMIN], revoked: ['old-1'] });
  assert.deepEqual(w2.peers['peer-a'].auth.revocation_register, [managerIdOf(pub('ik:old-1'))]);
  assert.deepEqual(w2.peers['peer-a'].doc.revoked_instances, ['old-1']);
  const r2 = ready(w2, 'peer-a', 'n2');
  assert.deepEqual(r2.j.present({ code: r2.inv.pairing_code, opt: { instance_key: pub('ik:old-1'), proof_label: 'ik:old-1' } }), { status: 409, code: 'key_in_use' });
  const r3 = ready(w2, 'peer-a', 'n3');
  assert.equal(r3.j.present({ code: r3.inv.pairing_code }).status, 202);
});

test('a removal revokes the manager, and the new root signs the set at the next epoch beside a statement the old root signed', () => {
  const w = new JoinWorld({ peers: { 'peer-a': { kind: 'cloud' }, 'peer-b': { kind: 'cloud' }, 'peer-c': { kind: 'cloud' } }, links: [['peer-a', 'peer-b'], ['peer-a', 'peer-c'], ['peer-b', 'peer-c']], admins: [ADMIN] });
  const a = w.peers['peer-a'];
  const d = provisioned(w);
  const r = retireAndRemove(w, 'peer-a', 'peer-c');
  assert.equal(r.status, 200);
  const s = setOf(a);
  assert.equal(s.authority_epoch, 2);
  assert.equal(a.auth.authority_epoch, 2);
  assert.equal(s.authority_revision, 2);
  assert.deepEqual(s.revoked, [managerIdOf(pub('ik:peer-c'))]);
  assert.deepEqual(a.auth.revocation_register, [managerIdOf(pub('ik:peer-c'))]);
  assert.equal(s.members.some((m) => m.instance_id === managerIdOf(pub('ik:peer-c'))), false);
  assert.equal(s.members.length, 2);
  assert.equal(a.auth.statements.length, 1);
  const st = a.auth.statements[0];
  const t = JSON.parse(st.rotation);
  assert.deepEqual(Object.keys(t), ['v', 'deployment_id', 'from_epoch', 'to_epoch', 'new_public_key', 'issued_at']);
  assert.deepEqual([t.v, t.from_epoch, t.to_epoch, t.deployment_id], [1, 1, 2, fwDeploymentId(w.depId)]);
  assert.equal(t.new_public_key, hexOf(a.doc.root_key));
  assert.equal(st.from_key, hexOf(pub('R1')));
  assert.equal(verifyDomain(pub('R1'), DOMAINS.dakrot, st.rotation, st.sig), true);
  assert.equal(verifyDomain(a.doc.root_key, DOMAINS.dakrot, st.rotation, st.sig), false);
  assert.equal(verifyDomain(a.doc.root_key, DOMAINS.authset, a.auth.authority_set, a.auth.authority_set_sig), true);
  assert.equal(d.check(managerIdOf(pub('ik:peer-c'))), 'accepted');
  assert.deepEqual(a.updateDevice(d), { status: 200, statements_sent: 1, device_status: 'ok' });
  assert.equal(d.record.epoch, 2);
  assert.equal(d.record.dak, hexOf(a.doc.root_key));
  assert.equal(d.check(managerIdOf(pub('ik:peer-c'))), 'issuer_revoked');
  // a removal by the owner's revocation, without a report, revokes the manager the same way
  const w2 = two();
  w2.fed.cut('peer-a', 'peer-b');
  w2.peers['peer-b'].retire('peer-a', { by: ADMIN });
  w2.peers['peer-b'].fed.finishRetirement('peer-a');
  assert.equal(w2.peers['peer-b'].removeFromCatalogue('peer-a', { owner: { by: ADMIN, action: 'revoke_retired_key' } }).status, 200);
  assert.deepEqual(setOf(w2.peers['peer-b']).revoked, [managerIdOf(pub('ik:peer-a'))]);
  assert.equal(setOf(w2.peers['peer-b']).authority_epoch, 2);
});

test('a peer keeps the newest eight statements; a device up to eight behind is updated in one delivery, one further, ahead or on another root needs the cable', () => {
  const w = one();
  const a = w.peers['peer-a'];
  const d1 = provisioned(w, 'peer-a', 'd1');
  const d2 = provisioned(w, 'peer-a', 'd2');
  for (let k = 0; k < 8; k++) a.rotateRoot();
  assert.equal(a.auth.authority_epoch, 9);
  assert.equal(a.auth.statements.length, 8);
  assert.equal(a.auth.authority_epoch - a.doc.root_chain.length, 0);
  assert.deepEqual(a.auth.statements.map((x) => JSON.parse(x.rotation).from_epoch), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(a.authorityView().statements_chain_ok, true);
  assert.deepEqual(a.updateDevice(d1), { status: 200, statements_sent: 8, device_status: 'ok' });
  assert.equal(d1.record.epoch, 9);
  a.rotateRoot();
  assert.equal(a.auth.statements.length, 8);
  assert.deepEqual(a.auth.statements.map((x) => JSON.parse(x.rotation).from_epoch), [2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(a.updateDevice(d2), { status: 409, code: 'device_needs_cable', behind: 9 });
  assert.equal(d2.record.epoch, 1);
  assert.deepEqual(a.updateDevice(d1), { status: 200, statements_sent: 1, device_status: 'ok' });
  // a device whose root this peer's statements do not continue
  const w2 = one();
  const fake = provisioned(w2, 'peer-a', 'f');
  fake.record = { ...fake.record, dak: hexOf(pub('R-other')) };
  assert.equal(w2.peers['peer-a'].updateDevice(fake).code, 'device_needs_cable');
  w2.peers['peer-a'].rotateRoot();
  assert.equal(w2.peers['peer-a'].updateDevice(fake).code, 'device_needs_cable');
  fake.record = { ...fake.record, epoch: 5 };
  assert.deepEqual(w2.peers['peer-a'].updateDevice(fake), { status: 409, code: 'device_needs_cable', behind: -3 });
  // the device itself takes at most eight statements, in order, from its own epoch and Deployment
  d2.factoryReset();
  assert.equal(d2.record, null);
  assert.equal(a.provisionDevice(d2).status, 200);
  assert.equal(d2.record.epoch, 10);
});

test('a set lists the newest sixteen revoked ids of a register every peer keeps whole', () => {
  const old = Array.from({ length: 15 }, (_, k) => `old-${k + 1}`);
  const w = new JoinWorld({ peers: { 'peer-a': { kind: 'cloud' }, 'peer-b': { kind: 'cloud' }, 'peer-c': { kind: 'cloud' } }, links: [['peer-a', 'peer-b'], ['peer-a', 'peer-c'], ['peer-b', 'peer-c']], admins: [ADMIN], revoked: old });
  const a = w.peers['peer-a'];
  assert.equal(setOf(a).revoked.length, 15);
  assert.equal(retireAndRemove(w, 'peer-a', 'peer-b').status, 200);
  assert.equal(setOf(a).revoked.length, 16);
  assert.equal(setOf(a).revoked[0], managerIdOf(pub('ik:old-1')));
  assert.equal(retireAndRemove(w, 'peer-a', 'peer-c').status, 200);
  assert.equal(a.auth.revocation_register.length, 17);
  assert.equal(setOf(a).revoked.length, 16);
  assert.deepEqual(setOf(a).revoked, a.auth.revocation_register.slice(1));
  assert.equal(setOf(a).revoked.includes(managerIdOf(pub('ik:old-1'))), false);
  assert.equal(setOf(a).revoked.at(-1), managerIdOf(pub('ik:peer-c')));
  const d = provisioned(w);
  assert.equal(d.check(managerIdOf(pub('ik:old-1'))), 'unknown_issuer');
  assert.equal(d.check(managerIdOf(pub('ik:old-2'))), 'issuer_revoked');
  // a register entry is not repeated when a removal names a manager the register already holds
  a.auth.revocation_register.push(managerIdOf(pub('ik:peer-a')));
  a.publish({ revoke: ['peer-a'] });
  assert.equal(a.auth.revocation_register.length, 18);
  assert.equal(a.auth.revocation_register.filter((m) => m === managerIdOf(pub('ik:peer-a'))).length, 1);
});

test('the fake device applies the firmware\'s checks of a set and of the statements before it, in order', () => {
  const w = one();
  const a = w.peers['peer-a'];
  const dep = fwDeploymentId(w.depId);
  const member = (label, rev) => ({ instance_id: managerIdOf(pub(label)), public_key: hexOf(pub(label)), admitted_revision: rev });
  const fresh = () => { const d = new Device('d'); assert.equal(a.provisionDevice(d).status, 200); return d; };
  const signed = (o, label = 'R1') => { const text = setText({ deploymentId: dep, epoch: 1, revision: 2, issuedAt: 0, members: [member('ik:peer-a', 1)], revoked: [], ...o }); return { authority_set: text, authority_set_sig: signDomain(label, DOMAINS.authset, text) }; };
  const upd = (o, label, rotations) => fresh().authorityUpdate({ ...signed(o, label), ...(rotations ? { rotations } : {}) });
  assert.deepEqual(upd({}), { status: 'ok' });
  assert.equal(upd({}, 'R-other').error, 'bad_authority_signature');
  assert.equal(fresh().authorityUpdate({ authority_set: 'not json', authority_set_sig: signDomain('R1', DOMAINS.authset, 'not json') }).error, 'bad_authority_set');
  assert.equal(upd({ deploymentId: '0'.repeat(32) }).error, 'wrong_deployment');
  assert.equal(upd({ epoch: 2 }).error, 'untrusted_authority_key');
  assert.equal(upd({ revision: 1, issuedAt: 5 }).error, 'bad_authority_set');
  assert.deepEqual(upd({ revision: 1 }), { status: 'ok', duplicate: true });
  assert.equal(upd({ revision: 0 }).error, 'bad_authority_set');
  assert.equal(upd({ revision: 0, members: [member('ik:peer-a', 0)] }).error, 'bad_authority_set');
  assert.equal(upd({ members: Array.from({ length: 9 }, (_, k) => member(`ik:m${k}`, 2)) }).error, 'bad_authority_set');
  assert.equal(upd({ members: Array.from({ length: 8 }, (_, k) => member(`ik:m${k}`, 2)) }).status, 'ok');
  assert.equal(upd({ revoked: Array.from({ length: 17 }, (_, k) => managerIdOf(pub(`ik:r${k}`))) }).error, 'bad_authority_set');
  assert.equal(upd({ revoked: Array.from({ length: 16 }, (_, k) => managerIdOf(pub(`ik:r${k}`))) }).status, 'ok');
  assert.equal(upd({ revoked: [managerIdOf(pub('ik:peer-a'))] }).error, 'bad_authority_set');
  assert.equal(upd({ members: [member('ik:peer-a', 1), { ...member('ik:x', 2), instance_id: managerIdOf(pub('ik:peer-a')).slice(0, 12) + 'f'.repeat(20) }] }).error, 'bad_authority_set');
  assert.equal(upd({ members: [member('ik:peer-a', 1), { ...member('ik:x', 2), public_key: hexOf(pub('ik:peer-a')) }] }).error, 'bad_authority_set');
  assert.equal(upd({ members: [member('ik:peer-a', 3)] }).error, 'bad_authority_set');
  assert.equal(upd({ members: [member('ik:peer-a', 0)] }).error, 'bad_authority_set');
  assert.equal(upd({ members: [{ ...member('ik:peer-a', 1), public_key: pub('ik:peer-a') }] }).error, 'bad_authority_set');
  assert.equal(upd({ members: [member('ik:new', 1), member('ik:peer-a', 1)] }).error, 'bad_authority_set');
  assert.equal(upd({ members: [member('ik:new', 2), member('ik:peer-a', 1)] }).status, 'ok');
  assert.equal(upd({ revoked: ['xyz'] }).error, 'bad_authority_set');
  // a lower revision is stale, the same bytes a duplicate, other bytes at the same revision refused
  const d = fresh();
  assert.equal(d.authorityUpdate(signed({ revision: 3 })).status, 'ok');
  assert.equal(d.authorityUpdate(signed({ revision: 2 })).error, 'stale_revision');
  assert.deepEqual(d.authorityUpdate(signed({ revision: 3 })), { status: 'ok', duplicate: true });
  assert.equal(d.authorityUpdate(signed({ revision: 3, issuedAt: 1 })).error, 'bad_authority_set');
  assert.equal(new Device('e').authorityUpdate(signed({})).error, 'unauthenticated');
  // a held member's revision is never lowered
  assert.equal(d.authorityUpdate(signed({ revision: 4, members: [member('ik:peer-a', 4)] })).status, 'ok');
  assert.equal(d.authorityUpdate(signed({ revision: 5, members: [member('ik:peer-a', 1)] })).error, 'bad_authority_set');
  // statements: in order, from the device's epoch, of its Deployment, at most eight
  const rot = (from, to, e, depId = dep) => { const text = rotationText({ deploymentId: depId, fromEpoch: e, newKey: pub(to), issuedAt: 0 }); return { rotation: text, sig: signDomain(from, DOMAINS.dakrot, text), from_key: hexOf(pub(from)) }; };
  assert.deepEqual(upd({ epoch: 2 }, 'R2', [rot('R1', 'R2', 1)]), { status: 'ok' });
  assert.equal(upd({ epoch: 2 }, 'R2', [rot('R-other', 'R2', 1)]).error, 'untrusted_authority_key');
  assert.equal(upd({ epoch: 3 }, 'R2', [rot('R1', 'R2', 2)]).error, 'untrusted_authority_key');
  assert.equal(upd({ epoch: 2 }, 'R2', [rot('R1', 'R2', 1, '0'.repeat(32))]).error, 'wrong_deployment');
  assert.equal(upd({ epoch: 2 }, 'R2', [{ ...rot('R1', 'R2', 1), sig: signDomain('R1', DOMAINS.authset, rot('R1', 'R2', 1).rotation) }]).error, 'untrusted_authority_key');
  assert.equal(upd({ epoch: 2 }, 'R2', [{ rotation: '{', sig: 'x' }]).error, 'untrusted_authority_key');
  const chain = (n) => Array.from({ length: n }, (_, k) => rot(k === 0 ? 'R1' : `R${k + 1}`, `R${k + 2}`, k + 1));
  assert.equal(upd({ epoch: 9 }, 'R9', chain(8)).status, 'ok');
  assert.equal(upd({ epoch: 10 }, 'R10', chain(9)).error, 'untrusted_authority_key');
  const rv = { ...rot('R1', 'R2', 1) };
  const t = JSON.parse(rv.rotation);
  const skip = JSON.stringify({ ...t, to_epoch: 3 });
  assert.equal(upd({ epoch: 3 }, 'R2', [{ rotation: skip, sig: signDomain('R1', DOMAINS.dakrot, skip) }]).error, 'untrusted_authority_key');
  assert.equal(upd({ epoch: 2 }, 'R2', [{ rotation: skip, sig: signDomain('R1', DOMAINS.dakrot, skip) }]).error, 'untrusted_authority_key');
  const elsewhere = JSON.stringify({ ...t, from_epoch: 7 });
  assert.equal(upd({ epoch: 2 }, 'R2', [{ rotation: elsewhere, sig: signDomain('R1', DOMAINS.dakrot, elsewhere) }]).error, 'untrusted_authority_key');
  assert.equal(rotationOf('R1', 'R2', dep, 1, 0).from_key, hexOf(pub('R1')));
  assert.equal(d.check(managerIdOf(pub('ik:peer-a'))), 'accepted');
  assert.equal(new Device('z').check('x'), 'unauthenticated');
  const big = upd({ epoch: 2 ** 31 + 1 });
  assert.equal(big.error, 'bad_authority_set');
  // a peer that holds no statement from the device's epoch sends the device to the cable rather than failing
  const lone = fresh();
  a.auth = { ...a.auth, authority_epoch: a.auth.authority_epoch + 1, statements: [] };
  assert.equal(a.updateDevice(lone).code, 'device_needs_cable');
});

test('every backup carries the current root sealed to the recovery key: real X25519, HKDF and ChaCha20-Poly1305, bound to the Deployment, the epoch and the root', () => {
  const w = two({ peers: { 'peer-a': { kind: 'cloud' }, 'peer-b': { kind: 'local', signer: false } } });
  assert.deepEqual(w.backup('peer-b', 'bk0'), { status: 403, code: 'root_not_held' });
  const r = w.backup('peer-a', 'bk1');
  assert.equal(r.has_sealed_root, true);
  assert.equal(r.has_secret_field, false);
  assert.equal(r.sealed_epoch, 1);
  const b = w.owner.backups.bk1;
  assert.deepEqual(b.device_authority, w.peers['peer-a'].auth);
  const env = b.sealed_root;
  assert.deepEqual(Object.keys(env), ['scheme', 'deployment_id', 'authority_epoch', 'root_key', 'ephemeral_key', 'ciphertext']);
  assert.equal(env.scheme, 'mecon-jr-root-seal-v1');
  assert.equal(env.deployment_id, w.depId);
  assert.equal(env.root_key, w.peers['peer-a'].doc.root_key);
  assert.equal(JSON.stringify(b).includes('"R1"'), false);
  assert.equal(Buffer.from(env.ciphertext, 'base64url').length, 'R1'.length + 16);
  assert.equal(openRoot(env, 'G'), 'R1');
  assert.equal(openRoot(env, 'G-other'), null);
  assert.equal(openRoot({ ...env, authority_epoch: 2 }, 'G'), null);
  assert.equal(openRoot({ ...env, deployment_id: 'dep_00000000000000000000000000000000' }, 'G'), null);
  assert.equal(openRoot({ ...env, root_key: pub('R2') }, 'G'), null);
  const ct = Buffer.from(env.ciphertext, 'base64url');
  ct[0] ^= 1;
  assert.equal(openRoot({ ...env, ciphertext: ct.toString('base64url') }, 'G'), null);
  const tag = Buffer.from(env.ciphertext, 'base64url');
  tag[tag.length - 1] ^= 1;
  assert.equal(openRoot({ ...env, ciphertext: tag.toString('base64url') }, 'G'), null);
  assert.equal(openRoot({ ...env, ephemeral_key: montgomeryOf('x') }, 'G'), null);
  // a seal of a label that is not the root it names does not open as that root
  const lie = sealRoot({ deploymentId: w.depId, epoch: 1, rootLabel: 'R1', recipient: montgomeryOf('G'), nonceSource: 'n' });
  assert.equal(openRoot({ ...lie, root_key: pub('R1') }, 'G'), 'R1');
  // each seal has its own one-use key; the recipient is the recovery key's X25519 form
  const again = sealRoot({ deploymentId: w.depId, epoch: 1, rootLabel: 'R1', recipient: montgomeryOf('G'), nonceSource: 'm' });
  assert.notEqual(again.ephemeral_key, lie.ephemeral_key);
  assert.notEqual(again.ciphertext, lie.ciphertext);
  assert.equal(w.recipients.get(pub('G')), montgomeryOf('G'));
  assert.notEqual(montgomeryOf('G'), montgomeryOf('G-other'));
  assert.equal(w.backup('peer-a', 'bk2').status, 200);
  assert.notEqual(w.owner.backups.bk2.sealed_root.ephemeral_key, env.ephemeral_key);
  // after a rotation the backup carries the new root at the new epoch
  w.peers['peer-a'].rotateRoot();
  w.backup('peer-a', 'bk3');
  assert.equal(w.owner.backups.bk3.sealed_root.authority_epoch, 2);
  assert.equal(openRoot(w.owner.backups.bk3.sealed_root, 'G'), 'R2');
});

test('a recovery from a backup refuses a sealed root that does not open or is not the backup\'s, and otherwise moves the devices by one statement the old root signs', () => {
  const w = two();
  const a = w.peers['peer-a'];
  const d = provisioned(w);
  a.rotateRoot();
  w.backup('peer-a', 'bk1');
  const b = w.owner.backups.bk1;
  const redigest = (x) => { const { digest, sealed_with: sw, ...body } = x; void digest; void sw; return { ...x, digest: sha256(canonOf(body)) }; };
  w.owner.backups.other = redigest({ ...b, sealed_root: w.sealRootTo(pub('G-other'), 'R2', 2) });
  w.owner.backups.epoch = redigest({ ...b, sealed_root: w.sealRootTo(pub('G'), 'R2', 3) });
  w.owner.backups.oldroot = redigest({ ...b, sealed_root: w.sealRootTo(pub('G'), 'R1', 2) });
  w.owner.backups.authepoch = redigest({ ...b, device_authority: { ...b.device_authority, authority_epoch: 3 } });
  w.fed.downSet.add('peer-a');
  w.fed.downSet.add('peer-b');
  const rec = (o) => w.recover({ host: 'peer-r', kind: 'local', deployment_id: w.depId, key: 'G', holder: 'owner', passphrase: PASS, ...o });
  for (const k of ['other', 'epoch', 'oldroot', 'authepoch']) assert.deepEqual(rec({ backup: k }), { status: 403, code: 'sealed_root_invalid' }, k);
  assert.equal(w.peers['peer-r'], undefined);
  const r = rec({ backup: 'bk1' });
  assert.equal(r.status, 200);
  assert.equal(r.devices_movable, true);
  assert.equal(r.authority_epoch, 3);
  const p = w.peers['peer-r'];
  assert.notEqual(p.rootLabel, 'R2');
  assert.equal(p.canSign(), true);
  const s = setOf(p);
  assert.equal(s.authority_epoch, 3);
  assert.equal(s.authority_revision, p.doc.version);
  assert.equal(s.authority_revision, 2 + STEP);
  assert.deepEqual(s.members.map((m) => m.instance_id), [managerIdOf(pub('ik:peer-r'))]);
  assert.deepEqual(s.members.map((m) => m.admitted_revision), [2 + STEP]);
  assert.deepEqual([...s.revoked].sort(), [managerIdOf(pub('ik:peer-a')), managerIdOf(pub('ik:peer-b'))].sort());
  assert.equal(p.auth.statements.length, 2);
  const last = p.auth.statements[1];
  assert.equal(last.from_key, hexOf(pub('R2')));
  assert.deepEqual([JSON.parse(last.rotation).from_epoch, JSON.parse(last.rotation).to_epoch], [2, 3]);
  assert.equal(JSON.parse(last.rotation).new_public_key, hexOf(p.doc.root_key));
  assert.equal(verifyDomain(pub('R2'), DOMAINS.dakrot, last.rotation, last.sig), true);
  assert.equal(p.authorityView().statements_chain_ok, true);
  assert.equal(p.auth.authority_epoch - p.doc.root_chain.length, 2);
  assert.deepEqual(p.updateDevice(d), { status: 200, statements_sent: 2, device_status: 'ok' });
  assert.equal(d.check(managerIdOf(pub('ik:peer-r'))), 'accepted');
  assert.equal(d.check(managerIdOf(pub('ik:peer-a'))), 'issuer_revoked');
  // a register already holding an old manager does not hold it twice
  assert.equal(new Set(p.auth.revocation_register).size, p.auth.revocation_register.length);
});

test('a recovery keeps the newest eight statements, and one from the key alone has no old root to move the devices', () => {
  const w = one();
  const a = w.peers['peer-a'];
  for (let k = 0; k < 8; k++) a.rotateRoot();
  w.backup('peer-a', 'bk1');
  w.fed.downSet.add('peer-a');
  const r = w.recover({ host: 'peer-r', kind: 'local', deployment_id: w.depId, key: 'G', backup: 'bk1', holder: 'owner', passphrase: PASS });
  const p = w.peers['peer-r'];
  assert.equal(r.authority_epoch, 10);
  assert.equal(p.auth.statements.length, 8);
  assert.deepEqual(p.auth.statements.map((x) => JSON.parse(x.rotation).from_epoch), [2, 3, 4, 5, 6, 7, 8, 9]);
  const w2 = one();
  const d = provisioned(w2);
  w2.fed.downSet.add('peer-a');
  const r2 = w2.recover({ host: 'peer-r', kind: 'local', deployment_id: w2.depId, key: 'G', holder: 'owner', passphrase: PASS, known: ['peer-a'] });
  assert.equal(r2.devices_movable, false);
  assert.equal(r2.authority_epoch, 1);
  const q = w2.peers['peer-r'];
  assert.deepEqual(q.auth.statements, []);
  assert.deepEqual(q.auth.revocation_register, []);
  assert.equal(setOf(q).authority_revision, q.doc.version);
  assert.deepEqual(q.updateDevice(d), { status: 409, code: 'device_needs_cable', behind: 0 });
  assert.equal(d.check(managerIdOf(pub('ik:peer-r'))), 'unknown_issuer');
  d.factoryReset();
  assert.equal(q.provisionDevice(d).status, 200);
  assert.equal(d.check(managerIdOf(pub('ik:peer-r'))), 'accepted');
});

test('the replay refuses a set that its catalogue\'s root did not sign, or that does not list the catalogue\'s instances', () => {
  const c = { id: 'x-01', title: 't', rules: ['jr-authset-sign'], setup: { peers: { 'peer-a': { kind: 'cloud' } }, links: [], admins: [ADMIN] }, steps: [{ do: 'rotate', peer: 'peer-a', expect: { status: 200 } }] };
  assert.deepEqual(replayCase(c), []);
  const orig = JPeer.prototype.rotateRoot;
  JPeer.prototype.rotateRoot = function lax() { const auth = this.auth; const r = orig.call(this); this.auth = auth; return r; };
  try { assert.match(replayCase(c).join('\n'), /is not signed by the root its catalogue names/); } finally { JPeer.prototype.rotateRoot = orig; }
  JPeer.prototype.rotateRoot = function lax() { const r = orig.call(this); this.auth = { ...this.auth, authority_epoch: this.auth.authority_epoch + 5 }; return r; };
  try { assert.match(replayCase(c).join('\n'), /names another Deployment or epoch/); } finally { JPeer.prototype.rotateRoot = orig; }
  const origP = JPeer.prototype.publish;
  JPeer.prototype.publish = function lax(o) { const auth = this.auth; const r = origP.call(this, o); this.auth = { ...this.auth, authority_set: auth.authority_set, authority_set_sig: signDomain(this.rootLabel, DOMAINS.authset, auth.authority_set) }; return r; };
  const j = { ...c, setup: { peers: { 'peer-a': { kind: 'cloud' }, 'peer-b': { kind: 'cloud' } }, links: [['peer-a', 'peer-b']], admins: [ADMIN] }, steps: [{ do: 'retire', peer: 'peer-a', target: 'peer-b', confirmation: { by: ADMIN }, expect: { status: 201 } }, { do: 'finish', peer: 'peer-a', target: 'peer-b', expect: { status: 201 } }, { do: 'remove', peer: 'peer-a', target: 'peer-b', owner: { by: ADMIN, action: 'revoke_retired_key' }, expect: { status: 200 } }] };
  try { assert.match(replayCase(j).join('\n'), /does not list exactly the full instances of its catalogue/); } finally { JPeer.prototype.publish = origP; }
  const origW = JPeer.prototype.wipe;
  JPeer.prototype.wipe = function lax() { const auth = this.auth; const r = origW.call(this); this.auth = auth; return r; };
  const tw = { ...j, steps: [j.steps[0], j.steps[1], { do: 'pull', peer: 'peer-b', from: 'peer-a', expect: { code: 'peer_retired' } }, { do: 'wipe', peer: 'peer-b', expect: { wiped: true } }] };
  try { assert.match(replayCase(tw).join('\n'), /is wiped and still holds data/); } finally { JPeer.prototype.wipe = origW; }
});

test('the validator refuses a device authority document the schema must refuse, and a backup without its sealed root', () => {
  refuses((r, w) => { const f = r('fixtures/examples.json'); delete f.golden.sealed_root.ciphertext; w('fixtures/examples.json', f); }, /the golden sealed_root does not match/, 'a sealed root without its ciphertext');
  refuses((r, w) => { const f = r('fixtures/examples.json'); f.golden.authority_set.deployment_id = `dep_${f.golden.authority_set.deployment_id}`; w('fixtures/examples.json', f); }, /the golden authority_set does not match/, 'a set naming the Deployment with dep_');
  refuses((r, w) => { const f = r('fixtures/examples.json'); delete f.golden.backup.sealed_root; w('fixtures/examples.json', f); }, /the golden backup does not match/, 'a backup without its sealed root');
  refuses((r, w) => { const f = r('fixtures/examples.json'); delete f.golden.device_authority; w('fixtures/examples.json', f); }, /no golden device_authority/, 'a missing golden');
});
const sha256 = (t) => createHash('sha256').update(t).digest('hex');
const canonOf = (v) => (v === null || typeof v !== 'object' ? JSON.stringify(v) : Array.isArray(v) ? `[${v.map(canonOf).join(',')}]` : `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonOf(v[k])}`).join(',')}}`);
