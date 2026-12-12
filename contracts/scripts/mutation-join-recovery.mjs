#!/usr/bin/env node
/**
 * Mutation check for the join and recovery contract checks: the fake world, peers and joiners
 * (join-recovery-reference.mjs) and the validator (validate-join-recovery.mjs). A fake that no case catches
 * when broken proves nothing, so each rule of the fake and each check of the validator is broken once.
 * Run from contracts/:   node scripts/mutation-join-recovery.mjs
 *
 * It runs the unmutated tests first as a control and aborts if they fail. Each mutant then breaks one rule in the
 * source (the pattern must occur exactly once), in a private copy of this directory, and runs `node --test join-recovery-check.test.mjs`. A mutant counts
 * as killed only when the run names at least one failing test; a crash, a syntax error or a timeout is
 * "inconclusive", never a kill. Several copies run at once (MUTATION_WORKERS, default 4). Any survivor,
 * inconclusive mutant or failing control makes the exit code non-zero.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoPath, selectChanged } from './lib/select-changed.mjs';
import { makeTestRunner } from './lib/run-tests.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const R = 'join-recovery-reference.mjs';
const V = 'validate-join-recovery.mjs';

/** @type {Array<{id:string, description:string, file:string, edits:Array<[string,string]>}>} */
const mk = (file) => (id, description, from, to) => ({ id, description, file, edits: [[from, to]] });
const r = mk(R);
const v = mk(V);
/** A check of the validator that is switched off: `if (cond) fail(` becomes `if (false) fail(`. */
const off = (id, description, cond) => v(id, description, `if (${cond}) fail(`, 'if (false) fail(');

const MUTANTS = [
  // numbers and tables
  r('k1', 'a code lives 901 seconds', 'code_ttl_s: 900,', 'code_ttl_s: 901,'),
  r('k2', 'a code allows six attempts', 'code_attempts: 5,', 'code_attempts: 6,'),
  r('k3', 'a join may wait 3601 seconds for approval', 'approval_window_s: 3600,', 'approval_window_s: 3601,'),
  r('k4', 'a challenge lives 121 seconds', 'challenge_ttl_s: 120,', 'challenge_ttl_s: 121,'),
  r('k5', 'a report is fresh for 301 seconds', 'report_ttl_s: 300,', 'report_ttl_s: 301,'),
  r('k6', 'a package lives 86401 seconds', 'package_ttl_s: 86400,', 'package_ttl_s: 86401,'),
  r('k7', 'a catalogue lives one second more than endpoint discovery allows', 'catalogue_validity_s: 2592000,', 'catalogue_validity_s: 2592001,'),
  r('k8', 'a catalogue may list nine endpoints', 'max_endpoints: 8,', 'max_endpoints: 9,'),
  r('k9', 'a chain may hold seventeen links', 'max_chain: 16,', 'max_chain: 17,'),
  r('k10', 'a peer may hold six undecided package joins', 'max_pending: 5,', 'max_pending: 6,'),
  r('k12', 'the code alphabet has an I for a 1', "export const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';", "export const CODE_ALPHABET = '0123456789ABCDEFGHIKMNPQRSTVWXYZ';"),
  r('k13', 'the code pattern groups three and five', '/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/', '/^[0-9A-HJKMNP-TV-Z]{3}-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{4}$/'),
  r('k14', 'an instance id may hold an underscore', 'export const INSTANCE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,59}$/;', 'export const INSTANCE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,59}$/;'),
  r('k15', 'a Proxy is an instance kind', "export const FULL_KINDS = ['cloud', 'local'];", "export const FULL_KINDS = ['cloud', 'local', 'proxy'];"),
  r('k16', 'the approval action is named otherwise', "approve: 'approve_join'", "approve: 'approve'"),
  r('k17', 'a cloud catalogue of two is cloud only', "if (n.cloud === 1 && !n.local && !n.proxy) return 'cloud_only';", "if (n.cloud >= 1 && !n.local && !n.proxy) return 'cloud_only';"),
  r('k18', 'two local peers are local only', "if (n.local === 1 && !n.cloud && !n.proxy) return 'local_only';", "if (n.local >= 1 && !n.cloud && !n.proxy) return 'local_only';"),
  r('k19', 'two Proxy addresses are local plus Proxy', "if (n.local === 1 && !n.cloud && n.proxy === 1) return 'local_proxy';", "if (n.local === 1 && !n.cloud && n.proxy >= 1) return 'local_proxy';"),
  r('k20', 'a cloud peer and a Proxy with no local peer is many local', "if (n.local >= 1 && n.cloud === 1 && n.proxy >= 1) return 'many_local_cloud_proxy';", "if (n.local >= 0 && n.cloud === 1 && n.proxy >= 1) return 'many_local_cloud_proxy';"),
  r('k21', 'a move from cloud to local joins no peer', "'cloud_only>local_only': { join: ['local'],", "'cloud_only>local_only': { join: [],"),
  r('k22', 'a seal opens with any key', 'export const unseal = (ownLabel, env) => (env && pub(ownLabel) === env.sealed_to && env.check', 'export const unseal = (ownLabel, env) => (env && env.check'),
  r('k23', 'a seal opens when it was changed', "&& env.check === sha(`${env.sealed_to}:${env.secret_label}`).slice(0, 16) ? env.secret_label : null);", '? env.secret_label : null);'),
  r('k24', 'a catalogue is valid for one second', 'issued_at: now, expires_at: now + PARAMS.catalogue_validity_s,', 'issued_at: now, expires_at: now + 1,'),
  r('k25', 'a chain link is signed over nothing', 'signature: sign(fromLabel, { from: pub(fromLabel), to: pub(toLabel) }) });', 'signature: sign(fromLabel, {}) });'),
  r('k26', 'a catalogue record loses its address', 'endpoint: e.id, origin: e.origin }));', 'endpoint: e.id }));'),
  // who may do what
  r('j1', 'a peer signs with any root it holds', "canSign() { return this.rootLabel !== null && this.doc !== null && pub(this.rootLabel) === this.doc.root_key; }", "canSign() { return this.rootLabel !== null && this.doc !== null; }"),
  r('j2', 'any authorized user is an administrator', "&& (this.fed.value('user', user)?.roles ?? []).includes('instance_admin'); }", '; }'),
  r('j3', 'a disabled administrator is an administrator', "isAdmin(user) { return this.fed !== null && this.fed.userAuthorized(user) &&", "isAdmin(user) { return this.fed !== null &&"),
  r('j4', 'a peer that is isolated still decides', "    if (!this.serving) return { status: 503, code: 'not_converged' };\n    if (this.fed && this.fed.isolated()) return { status: 403, code: 'authorization_stale', authz_age_s: this.fed.authzAge() };\n    if (!this.isAdmin(admin))", "    if (!this.serving) return { status: 503, code: 'not_converged' };\n    if (false) return { status: 403, code: 'authorization_stale', authz_age_s: this.fed.authzAge() };\n    if (!this.isAdmin(admin))"),
  r('j5', 'a peer that has not converged still decides', "    if (!this.serving) return { status: 503, code: 'not_converged' };\n    if (this.fed && this.fed.isolated()) return { status: 403, code: 'authorization_stale', authz_age_s: this.fed.authzAge() };\n    if (!this.isAdmin(admin))", "    if (false) return { status: 503, code: 'not_converged' };\n    if (this.fed && this.fed.isolated()) return { status: 403, code: 'authorization_stale', authz_age_s: this.fed.authzAge() };\n    if (!this.isAdmin(admin))"),
  r('j6', 'anyone may act as an administrator', "    if (!this.isAdmin(admin)) return { status: 403, code: 'not_admin' };\n    return null;", '    return null;'),
  r('j7', 'an invitation of any kind is made', "    if (!FULL_KINDS.includes(kind)) return { status: 400, code: 'bad_kind' };\n    const life", '    const life'),
  r('j8', 'an invitation may live a day', 'life > PARAMS.code_ttl_s)', 'life > 86400)'),
  r('j9', 'an invitation may live no seconds', 'life < 1 ||', 'life < 0 ||'),
  r('j10', 'an invitation may live a fractional time', '!Number.isInteger(life) ||', ''),
  r('j11', 'an invitation lives the default whatever was asked', 'expires_at: this.now() + life,', 'expires_at: this.now() + PARAMS.code_ttl_s,'),
  r('j12', 'the invitation keeps the code', 'used: false, attempts: 0, cancelled: false, created_by: admin,', 'code, used: false, attempts: 0, cancelled: false, created_by: admin,'),
  r('j13', 'the code is written in groups of five', 'code = `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8, 12)}`;\n    const rec', 'code = `${code.slice(0, 5)}-${code.slice(5, 8)}-${code.slice(8, 12)}`;\n    const rec'),
  r('j14', 'the code is 11 characters', 'for (let i = 0; i < 12; i++) code +=', 'for (let i = 0; i < 11; i++) code +='),
  r('j15', 'the invitation names the lowest version one', 'min_catalogue_version: this.doc.version };\n    this.invites', 'min_catalogue_version: 1 };\n    this.invites'),
  r('j16', 'a list shows that a code is held', 'shows_code: false,', 'shows_code: true,'),
  r('j17', 'a cancelled invitation stays good', '    rec.cancelled = true;\n    return', '    return'),
  r('j18', 'a cancel of an unknown invitation is accepted', "    if (!rec) return { status: 404, code: 'unknown_code' };\n    rec.cancelled = true;", '    rec.cancelled = true;'),
  r('j19', 'a hello that names another Deployment is answered', "    if (req.deployment_id !== this.world.depId) return { status: 403, code: 'foreign_deployment' };\n    if (!this.doc) return", '    if (!this.doc) return'),
  r('j20', 'a challenge may be used twice', '    ch.used = true;\n    if (!FULL_KINDS', '    if (!FULL_KINDS'),
  r('j21', 'a challenge lasts through its last second', 'this.now() - ch.at > PARAMS.challenge_ttl_s) return', 'this.now() - ch.at >= PARAMS.challenge_ttl_s) return'),
  r('j22', 'a challenge never goes stale', ' || this.now() - ch.at > PARAMS.challenge_ttl_s) return', ') return'),
  r('j23', 'a presentation for another Deployment is read', "    if (req.deployment_id !== this.world.depId) return { status: 403, code: 'foreign_deployment' };\n    if (!this.serving)", '    if (!this.serving)'),
  r('j24', 'a peer that has not converged takes a presentation', "    if (!this.serving) return { status: 503, code: 'not_converged' };\n    if (this.fed && this.fed.isolated()) return { status: 403, code: 'authorization_stale', authz_age_s: this.fed.authzAge() };\n    const ch", "    if (this.fed && this.fed.isolated()) return { status: 403, code: 'authorization_stale', authz_age_s: this.fed.authzAge() };\n    const ch"),
  r('j25', 'an isolated peer takes a presentation', "    if (this.fed && this.fed.isolated()) return { status: 403, code: 'authorization_stale', authz_age_s: this.fed.authzAge() };\n    const ch", '    const ch'),
  r('j26', 'a presentation of any kind is read', "    if (!FULL_KINDS.includes(req.kind)) return { status: 400, code: 'bad_kind' };\n", ''),
  r('j27', 'the sixth undecided package join is taken', 'length >= PARAMS.max_pending) return', 'length > PARAMS.max_pending) return'),
  r('j28', 'a decided package join counts as undecided', "[...this.pending.values()].filter((p) => p.state === 'pending').length >= PARAMS.max_pending", '[...this.pending.values()].length >= PARAMS.max_pending'),
  r('j29', 'another inviting instance takes the presentation', "      if (req.inviting_instance !== this.id) return { status: 403, code: 'wrong_inviting_instance' };\n", ''),
  r('j30', 'an unknown invitation is read as nothing', "      if (!inv) return { status: 404, code: 'unknown_code' };\n", ''),
  r('j31', 'a cancelled invitation is accepted', "      if (inv.cancelled) return { status: 410, code: 'code_revoked' };\n", ''),
  r('j32', 'a spent invitation is accepted', "      if (inv.used) return { status: 410, code: 'code_used' };\n", ''),
  r('j33', 'a locked invitation locks one attempt late', 'if (inv.attempts >= PARAMS.code_attempts) return', 'if (inv.attempts > PARAMS.code_attempts) return'),
  r('j34', 'an invitation lives through its last second', 'if (this.now() >= inv.expires_at) return', 'if (this.now() > inv.expires_at) return'),
  r('j35', 'a code is read in the case it was written', "String(req.code ?? '').toUpperCase().replace(/[\\s-]/g, '')", "String(req.code ?? '').replace(/[\\s-]/g, '')"),
  r('j36', 'spaces in a code are kept', "String(req.code ?? '').toUpperCase().replace(/[\\s-]/g, '')", "String(req.code ?? '').toUpperCase().replace(/-/g, '')"),
  r('j37', 'a malformed code is a wrong code', "      if (!new RegExp(`^[${CODE_ALPHABET}]{12}$`).test(code)) return { status: 400, code: 'bad_code_format' };\n", ''),
  r('j38', 'a wrong code is not counted', '        inv.attempts += 1;\n', ''),
  r('j39', 'a wrong code reports one attempt too many', 'attempts_left: Math.max(0, PARAMS.code_attempts - inv.attempts) }', 'attempts_left: Math.max(0, PARAMS.code_attempts - inv.attempts + 1) }'),
  r('j40', 'a code of another kind is accepted', "      if (inv.kind !== req.kind) return { status: 409, code: 'kind_mismatch' };\n", ''),
  r('j41', 'an instance id of any form is accepted', "    if (!INSTANCE_ID_PATTERN.test(String(req.instance_id ?? ''))) return { status: 400, code: 'bad_instance_id' };\n", ''),
  r('j42', 'an id the catalogue revoked may be used again', '...this.doc.endpoints.map((e) => e.instance_id), ...this.doc.revoked_instances, ...', '...this.doc.endpoints.map((e) => e.instance_id), ...'),
  r('j43', 'an id a pending join names may be used again', ", ...[...this.pending.values()].filter((p) => p.state === 'pending').map((p) => p.instance_id)]);", ']);'),
  r('j45', 'a key that is listed may be listed again', "    if (this.doc.endpoints.some((e) => e.instance_key === req.instance_key)) return { status: 409, code: 'key_in_use' };\n", ''),
  r('j46', 'a proof of possession is not checked', "    if (!verifySig(req.instance_key, signed, proof)) return { status: 401, code: 'bad_possession_proof' };\n", ''),
  r('j47', 'a spent invitation is not marked spent', '    if (inv) inv.used = true;\n', ''),
  r('j48', 'a pending join is a signer whatever was asked', 'signer: inv?.signer ?? false, presented_at', 'signer: true, presented_at'),
  // approval and the catalogue
  r('a1', 'approval lasts through its last second and one more', 'if (this.now() - rec.presented_at > PARAMS.approval_window_s) { rec.state', 'if (this.now() - rec.presented_at >= PARAMS.approval_window_s) { rec.state'),
  r('a2', 'the decision is told at 3600 seconds as expired', 'this.now() - rec.presented_at > PARAMS.approval_window_s ? {', 'this.now() - rec.presented_at >= PARAMS.approval_window_s ? {'),
  r('a3', 'an expired join is not marked expired', "{ rec.state = 'expired'; return", '{ return'),
  r('a4', 'a peer that does not hold the root approves', "    if (!this.canSign()) return { status: 403, code: 'root_not_held' };\n    if (this.doc.endpoints.length >= PARAMS.max_endpoints) return { status: 409, code: 'too_many_endpoints' };\n    const managerId", "    if (this.doc.endpoints.length >= PARAMS.max_endpoints) return { status: 409, code: 'too_many_endpoints' };\n    const managerId"),
  r('a5', 'a ninth endpoint is listed by approval', "    if (this.doc.endpoints.length >= PARAMS.max_endpoints) return { status: 409, code: 'too_many_endpoints' };\n    const managerId", "    if (this.doc.endpoints.length > PARAMS.max_endpoints) return { status: 409, code: 'too_many_endpoints' };\n    const managerId"),
  r('a6', 'a ninth endpoint is listed for a Proxy', "    if (this.doc.endpoints.length >= PARAMS.max_endpoints) return { status: 409, code: 'too_many_endpoints' };\n    const n =", "    if (this.doc.endpoints.length > PARAMS.max_endpoints) return { status: 409, code: 'too_many_endpoints' };\n    const n ="),
  r('a7', 'every approved peer is a signer by default', '(signer ?? rec.signer) === true', '(signer ?? true) === true'),
  r('a8', 'the approval action is not the contract\'s', 'action: ACTIONS.approve, join_id', "action: 'approved', join_id"),
  r('a9', 'the approval names nobody', '{ by: admin, at: this.now(), action: ACTIONS.approve', "{ by: 'x', at: this.now(), action: ACTIONS.approve"),
  r('a10', 'approval makes no registry event', "    const r = this.fed.emit({ kind: 'peer', entity: rec.instance_id, data: { state: 'active', approval } });\n    if (r.status !== 201) return r;\n", ''),
  r('a11', 'a rejection leaves the join pending', "    rec.state = 'rejected';\n", ''),
  r('a12', 'a join that is not pending is approved', "    if (!rec || rec.state !== 'pending') return { status: 409, code: 'join_not_pending' };\n    if (this.now() - rec.presented_at > PARAMS.approval_window_s) { rec.state", "    if (!rec) return { status: 409, code: 'join_not_pending' };\n    if (this.now() - rec.presented_at > PARAMS.approval_window_s) { rec.state"),
  r('a13', 'a join that is not pending is rejected', "    if (!rec || rec.state !== 'pending') return { status: 409, code: 'join_not_pending' };\n    rec.state = 'rejected';", "    if (!rec) return { status: 409, code: 'join_not_pending' };\n    rec.state = 'rejected';"),
  r('a14', 'an approved join is not marked approved', "    rec.state = 'approved';\n", ''),
  r('a15', 'a rejected join is given the catalogue', "    if (rec.state === 'rejected') return { status: 403, code: 'join_rejected' };\n", ''),
  r('a16', 'a pending join is given the catalogue', "    if (rec.state === 'pending') return this.now()", "    if (false) return this.now()"),
  r('a17', 'an expired join is given the catalogue', "    if (rec.state === 'expired') return { status: 410, code: 'approval_expired' };\n", ''),
  r('a18', 'a join nobody presented is given the catalogue', "    if (!rec) return { status: 404, code: 'join_not_pending' };\n    if (rec.state === 'pending')", "    if (rec.state === 'pending')"),
  r('a19', 'a new version has the same number', 'version: doc.version + 1, now: this.now(), endpoints: [...keep, ...add]', 'version: doc.version, now: this.now(), endpoints: [...keep, ...add]'),
  r('a20', 'a new version forgets the revoked', 'revoked: [...doc.revoked_instances, ...revoke], recovery', 'revoked: [...revoke], recovery'),
  r('a21', 'a new version lists no addition', 'endpoints: [...keep, ...add], revoked', 'endpoints: [...keep], revoked'),
  r('a22', 'a rotation adds no link', 'chain = [...chain, link(this.rootLabel, rotate)]; rootLabel = rotate;', 'rootLabel = rotate;'),
  r('a23', 'a rotation is signed by the old root', 'chain = [...chain, link(this.rootLabel, rotate)]; rootLabel = rotate;', 'chain = [...chain, link(this.rootLabel, rotate)];'),
  r('a24', 'a rotation leaves the peer holding the old root', '    if (rotate) this.rootLabel = rotate;\n', ''),
  r('a25', 'removing an instance keeps its endpoint', '!remove.includes(e.id) &&', 'true &&'),
  r('a26', 'removing an address keeps it', '!removeEndpoints.includes(e.endpoint)', 'true'),
  r('a27', 'a revoked instance is still known to federation', '    this.fed.setCatalogue({ version: this.doc.version, add, revoke: this.doc.revoked_instances, remove: gone });', '    this.fed.setCatalogue({ version: this.doc.version, add, revoke: [], remove: gone });'),
  r('a28', 'a refresh from a peer that is cut off is read', ' || !this.world.fed.linked(this.id, from)', ''),
  r('a29', 'a refresh reads the real document of a forging peer', 'clone(src.forged?.doc ?? src.doc)', 'clone(src.doc)'),
  r('a30', 'a refresh accepts any root', 'root_key: this.doc.root_key, version: this.doc.version', 'root_key: doc.root_key, version: this.doc.version'),
  r('a31', 'a refresh accepts a lower version', 'root_key: this.doc.root_key, version: this.doc.version,', 'root_key: this.doc.root_key, version: 0,'),
  r('a32', 'a refresh accepts another document of one version', "digests: { [this.doc.form]: docDigest(this.doc) }", 'digests: {}'),
  r('a33', 'a refresh does not take the document in', "    this.doc = doc;\n    // The set comes", "    // The set comes"),
  r('a34', 'a refresh never sees a changed root', 'root_changed: doc.root_key !== before }', 'root_changed: false }'),
  r('a35', 'a peer that has caught up never serves', '{ this.firstConverged = true; this.serving = true; }', '{ this.firstConverged = true; }'),
  r('a36', 'a report is not signed', 'return { ...body, signature: sign(this.keyLabel, body) };\n  }\n  /** Gives', "return { ...body, signature: 'sig:x' };\n  }\n  /** Gives"),
  r('a37', 'a peer that does not hold the root gives it', "    if (!this.canSign()) return { status: 403, code: 'root_not_held' };\n    const ep = this.doc.endpoints.find((e) => e.instance_id === toId", "    const ep = this.doc.endpoints.find((e) => e.instance_id === toId"),
  r('a38', 'a report that does not verify is read', '!report || !verifySig(ep.instance_key, body, signature) ||', '!report ||'),
  r('a39', 'a report of another instance is read', ' || report.instance_id !== toId) return', ') return'),
  r('a40', 'a report fresh for its last second and one more is read', 'this.now() - report.at > PARAMS.report_ttl_s) return', 'this.now() - report.at >= PARAMS.report_ttl_s) return'),
  r('a41', 'a peer that is behind is given the root', '(report.vector[o] ?? 0) < this.fed.have(o)', 'false'),
  r('a42', 'an origin missing from a report counts as held', '(report.vector[o] ?? 0)', '(report.vector[o] ?? 9999)'),
  r('a43', 'the root is not kept by its receiver', '    target.rootLabel = opened;\n', ''),
  r('a44', 'the root is sealed to another key', 'seal(ep.instance_key, this.rootLabel)', "seal(pub('ik:other'), this.rootLabel)"),
  r('a45', 'a chain of sixteen links may be rotated', 'if (this.doc.root_chain.length >= PARAMS.max_chain) return { status: 409, code: \'chain_full\' };\n    const next', 'if (this.doc.root_chain.length > PARAMS.max_chain) return { status: 409, code: \'chain_full\' };\n    const next'),
  r('a46', 'a rotation changes nothing', 'this.publish({ rotate: next })', 'this.publish({})'),
  // retirement and removal
  r('t1', 'a retirement needs no confirmation', "    if (!confirmation) return { status: 400, code: 'confirmation_required' };\n    const others", '    const others'),
  r('t2', 'the target counts as a peer that remains', "filter((i) => i !== target && !['retiring', 'retired']", "filter((i) => true && !['retiring', 'retired']"),
  r('t3', 'a peer that is retiring counts as one that remains', "!['retiring', 'retired'].includes(this.fed.registryState(i))", 'true'),
  r('t4', 'the retiring peer counts as one that remains', '.concat(target === this.id ? [] : [this])', '.concat([this])'),
  r('t5', 'the last peer may be retired', "    if (!remaining.length) return { status: 409, code: 'no_remaining_peer' };\n", ''),
  r('t6', 'the last signer may be retired', "if (this.wasSigner(target) && !remaining.some((p) => p.canSign())) return", 'if (false) return'),
  r('t7', 'every peer is judged a signer', "return ev?.data?.approval?.signer === true;", 'return true;'),
  r('t8', 'the signer of another peer is read', "e.kind === 'peer' && e.entity_id === target && e.data?.state === 'active'", "e.kind === 'peer' && e.data?.state === 'active'"),
  r('t10', 'a report is signed over nothing', 'const report = { ...body, signature: sign(this.keyLabel, body) };', "const report = { ...body, signature: 'sig:x' };"),
  r('t11', 'a report names another final sequence', 'final_seq: me.data.final_seq, at: this.now() };\n    const report', 'final_seq: 0, at: this.now() };\n    const report'),
  r('t12', 'a wipe leaves the root key', '    this.rootLabel = null;\n    this.doc = null;', '    this.doc = null;'),
  r('t13', 'a wipe leaves the catalogue', '    this.doc = null;\n    this.auth = null;\n    this.invites', '    this.auth = null;\n    this.invites'),
  r('t14', 'a wipe leaves the invitations', '    this.invites = new Map();\n    this.pending = new Map();\n    this.sessions = new Map();\n    this.serving = false;', '    this.pending = new Map();\n    this.sessions = new Map();\n    this.serving = false;'),
  r('t15', 'a wipe leaves the pending joins', '    this.pending = new Map();\n    this.sessions = new Map();\n    this.serving = false;', '    this.sessions = new Map();\n    this.serving = false;'),
  r('t16', 'a wipe leaves the sessions', '    this.sessions = new Map();\n    this.serving = false;', '    this.serving = false;'),
  r('t17', 'a wiped peer goes on serving', '    this.serving = false;\n    return { wiped: true, report };', '    return { wiped: true, report };'),
  r('t18', 'a wiped peer is not marked wiped', '    this.wiped = true;\n    this.rootLabel', '    this.rootLabel'),
  r('t19', 'a peer that does not hold the root removes', "    if (!this.canSign()) return { status: 403, code: 'root_not_held' };\n    const ep = this.doc.endpoints.find((e) => e.instance_id === target && FULL_KINDS", "    const ep = this.doc.endpoints.find((e) => e.instance_id === target && FULL_KINDS"),
  r('t20', 'an instance that is not listed is removed', "    if (!ep) return { status: 404, code: 'not_listed' };\n    let rotate", '    let rotate'),
  r('t21', 'a peer that is not retired is removed', "    if (!rec || rec.data.state !== 'retired') return { status: 409, code: 'retire_not_complete' };", "    if (!rec) return { status: 409, code: 'retire_not_complete' };"),
  r('t22', 'anyone may revoke a retired key', "        if (!this.isAdmin(owner.by)) return { status: 403, code: 'not_admin' };\n        if (owner.action", '        if (owner.action'),
  r('t23', 'any action revokes a retired key', "        if (owner.action !== ACTIONS.revoke) return { status: 400, code: 'confirmation_required' };\n", ''),
  r('t24', 'a report is not needed', "        if (!report) return { status: 409, code: 'report_missing' };\n", ''),
  r('t25', 'a report need not verify', '!verifySig(ep.instance_key, body, signature) || report.instance_id !== target ||', 'report.instance_id !== target ||'),
  r('t26', 'a report of another instance is read for removal', '|| report.instance_id !== target ||', '||'),
  r('t27', 'a report of another final sequence is read', '|| report.final_seq !== rec.data.final_seq) return', ') return'),
  r('t28', 'a removal past the last link is made', "      if (this.doc.root_chain.length >= PARAMS.max_chain) return { status: 409, code: 'chain_full' };\n      rotate", "      rotate"),
  r('t29', 'a removal does not rotate the root', "      rotate = `R${this.doc.root_chain.length + 1}`;\n    }", '      rotate = null;\n    }'),
  r('t30', 'a removal does not revoke', 'this.publish({ remove: [target], revoke: [target], rotate })', 'this.publish({ remove: [target], revoke: [], rotate })'),
  r('t31', 'a removal leaves the instance listed', 'this.publish({ remove: [target], revoke: [target], rotate })', 'this.publish({ remove: [], revoke: [target], rotate })'),
  r('t32', 'a removal is reported as not rotated', 'rotated: doc.root_key !== before, revoked', 'rotated: false, revoked'),
  // Proxy addresses
  r('x1', 'a peer that does not hold the root lists a Proxy', "    if (!this.canSign()) return { status: 403, code: 'root_not_held' };\n    const own", '    const own'),
  r('x2', 'a Proxy is listed for an instance that is not listed', "    if (!own) return { status: 404, code: 'not_listed' };\n    if (own.kind", '    if (own.kind'),
  r('x3', 'a Proxy is listed for a cloud peer', "    if (own.kind !== 'local') return { status: 409, code: 'proxy_needs_local' };\n", ''),
  r('x4', 'a Proxy address is numbered from zero', "filter((e) => e.kind === 'proxy').length + 1;", "filter((e) => e.kind === 'proxy').length;"),
  r('x5', 'a Proxy address has another instance\'s key', "{ id: instance, kind: 'proxy', endpoint:", "{ id: 'someone', kind: 'proxy', endpoint:"),
  r('x6', 'a peer that does not hold the root removes a Proxy', "    if (!this.canSign()) return { status: 403, code: 'root_not_held' };\n    const ep = this.doc.endpoints.find((e) => e.kind === 'proxy'", "    const ep = this.doc.endpoints.find((e) => e.kind === 'proxy'"),
  r('x7', 'an address that is not listed is removed', "    if (!ep) return { status: 404, code: 'not_listed' };\n    const doc = this.publish({ removeEndpoints", '    const doc = this.publish({ removeEndpoints'),
  r('x8', 'removing a Proxy revokes nothing but says it did', 'rotated: false, revoked: false }', 'rotated: false, revoked: true }'),
  // sessions and grants
  r('g1', 'a grant of a revoked instance is accepted', "    if (this.doc.revoked_instances.includes(grant.issuer)) return { status: 403, code: 'instance_revoked' };\n", ''),
  r('g2', 'a grant of an instance that is not listed is accepted', "    if (!ep) return { status: 403, code: 'unknown_instance' };\n    const { signature, ...body } = grant;", '    const { signature, ...body } = grant;'),
  r('g3', 'a grant need not verify', "    if (!verifySig(ep.instance_key, body, signature)) return { status: 401, code: 'bad_possession_proof' };\n", ''),
  r('g4', 'every session is known', "this.sessions.has(token) ? { status: 200,", "true ? { status: 200,"),
  r('g5', 'a peer that has not converged signs a user in', "    if (!this.serving) return { status: 503, code: 'not_converged' };\n    return this.fed.authz", "    return this.fed.authz"),
  r('g6', 'a peer that has not converged makes events', 'emit(spec) { return this.serving ? this.fed.emit(spec)', 'emit(spec) { return true ? this.fed.emit(spec)'),
  // the new peer
  r('h1', 'a hello to a peer that is down is answered', "    if (!target || !target.up) return { status: 0, code: 'unreachable' };\n    this.invitation", '    this.invitation'),
  r('h2', 'a catalogue that fails is accepted', "    if (!ok.ok) return { status: 0, code: 'catalogue_rejected', reason: ok.reason };\n    if (!recoveryMarkerOk(r.doc)) return", '    if (!recoveryMarkerOk(r.doc)) return'),
  r('h3', 'a catalogue of the lowest version is stale', 'if (r.doc.version < invitation.min_catalogue_version) return', 'if (r.doc.version <= invitation.min_catalogue_version) return'),
  r('h4', 'a catalogue of any version is fresh', 'if (r.doc.version < invitation.min_catalogue_version) return', 'if (false) return'),
  r('h5', 'an inviting instance that is not listed is believed', "      if (!ep) return { status: 0, code: 'identity_unproven', reason: 'not_listed' };\n", ''),
  r('h6', 'any instance may answer for the inviting one', "      if (peerId !== inviting) return { status: 0, code: 'wrong_inviting_instance' };\n", ''),
  r('h7', 'an answer signed by another key is believed', "      if (r.identity.instance_id !== inviting || !verifySig(ep.instance_key, { instance_id: inviting, audience: this.id, nonce, deployment_id: invitation.deployment_id }, r.identity.signature)) return { status: 0, code: 'identity_unproven', reason: 'bad_answer' };\n", ''),
  r('h8', 'an inviting instance is never checked', 'if (!opt.unchecked) {', 'if (false) {'),
  r('h9', 'a checked hello may be unchecked', 'if (!opt.unchecked) {', 'if (!opt.unchecked && false) {'),
  r('h10', 'the code is sent before the other side is verified', "    if (!this.verified && !opt.skip_verify) return { status: 0, code: 'verify_first' };\n", ''),
  r('h11', 'the code goes unrecorded', '    this.codeSentTo.push(peerId);\n', ''),
  r('h12', 'a join is completed with a catalogue that fails', "    if (!ok.ok) return { status: 0, code: 'catalogue_rejected', reason: ok.reason };\n    const ep = r.doc.endpoints.find((e) => e.instance_id === this.id);", '    const ep = r.doc.endpoints.find((e) => e.instance_id === this.id);'),
  r('h13', 'a join is completed with a catalogue that does not list the peer', "    if (!ep || ep.instance_key !== pub(this.keyLabel)) return { status: 0, code: 'not_listed' };\n", ''),
  r('h14', 'a join is completed with another key listed', '|| ep.instance_key !== pub(this.keyLabel)) return', ') return'),
  r('h15', 'a join is completed against a peer that is down', "    if (!target || !target.up) return { status: 0, code: 'unreachable' };\n    const r = target.serveJoin", '    const r = target.serveJoin'),
  // the owner's side: backups and recovery
  r('b1', 'a backup of a peer that is down is made', "    if (!p.up || !p.fed) return { status: 0, code: 'unreachable' };\n    // A backup carries", '    // A backup carries'),
  r('b2', 'a backup holds a field of a secret\'s name', 'entries: clone(p.fed.compacted()), vector:', 'entries: clone(p.fed.compacted()), signing_key: 1, vector:'),
  r('b3', 'a backup is of the whole log, not the snapshot', 'entries: clone(p.fed.compacted())', 'entries: clone(p.fed.log)'),
  r('b4', 'a backup holds no vector', "vector: Object.fromEntries([...origins].sort().map((o) => [o, p.fed.have(o)])),\n      device_authority", 'vector: {},\n      device_authority'),
  r('b5', 'a backup is not sealed', "sealed_with: 'passphrase' };\n    return { status: 200, entries", "sealed_with: 'none' };\n    return { status: 200, entries"),
  r('c1', 'recovery runs without the key', "    if (key === null || key === undefined) return { status: 403, code: 'recovery_key_required' };\n", ''),
  r('c2', 'recovery runs with any key', "    if (deploymentIdOf(pub(key)) !== depId) return { status: 403, code: 'recovery_key_wrong' };\n", ''),
  r('c3', 'recovery runs with a backup that does not exist', "    if (bk && !backup) return { status: 404, code: 'recovery_backup_foreign' };\n", ''),
  r('c4', 'recovery runs with a backup of another Deployment', "      if (backup.deployment_id !== depId) return { status: 403, code: 'recovery_backup_foreign' };\n", ''),
  r('c5', 'recovery runs with a backup that was changed', "      if (sha(canon(body)) !== digest) return { status: 409, code: 'backup_tampered' };\n", ''),
  r('c6', 'recovery runs beside a peer that answers', "    if (survivors.length) return { status: 409, code: 'recovery_not_needed', answering: survivors };\n", ''),
  r('c7', 'a peer that is down counts as a survivor', '.filter((i) => this.peers[i]?.up);', '.filter((i) => this.peers[i]);'),
  r('c8', 'the instances the owner names are not looked for', '...new Set([...(backup ? instancesOf(backup.catalogue).map((e) => e.id) : []), ...known])]', '...new Set([...(backup ? instancesOf(backup.catalogue).map((e) => e.id) : [])])]'),
  r('c12', 'a used instance id is used again', '    if (oldIds.includes(host) || !INSTANCE_ID_PATTERN.test(host))', '    if (!INSTANCE_ID_PATTERN.test(host))'),
  r('c13', 'any host id is used', '    if (oldIds.includes(host) || !INSTANCE_ID_PATTERN.test(host))', '    if (oldIds.includes(host))'),
  r('c14', 'a recovery continues the old chain from no link', 'const fresh = [link(key, rootLabel)];', 'const fresh = [];'),
  r('c15', 'a recovery numbers the catalogue from the backup', '(backup?.catalogue.version ?? 0) + PARAMS.recovery_version_step', '0 + PARAMS.recovery_version_step'),
  r('c16', 'a recovery numbers a keyless catalogue from one', '(backup?.catalogue.version ?? 0) + PARAMS.recovery_version_step', '(backup?.catalogue.version ?? 1) + PARAMS.recovery_version_step'),
  r('c17', 'a recovery revokes no old instance', 'revoked: [...new Set(oldIds)], recovery', 'revoked: [], recovery'),
  r('c18', 'a recovery does not hold the new root', '    jp.rootLabel = rootLabel;\n    jp.auth', '    jp.auth'),
  r('c19', 'a recovered peer does not serve', "new JPeer(this, host, kind, { serving: true })", "new JPeer(this, host, kind, { serving: false })"),
  r('c20', 'a recovery does not know the old origins', '    for (const o of new Set(oldIds)) fp.catalogue.keys[o] = `ik:${o}`;\n', ''),
  r('c21', 'a recovery leaves the old instances able to authenticate', '    for (const o of new Set(oldIds)) fp.catalogue.revoked.add(o);\n', ''),
  r('c22', 'a recovery restores nothing', 'if (backup) for (const e of backup.entries) if', 'if (false) for (const e of []) if'),
  r('c23', 'a recovery forgets what the backup held of each origin', '    if (backup) for (const [o, n] of Object.entries(backup.vector)) fp.floor[o] = Math.max(fp.floor[o] ?? 0, n);\n', ''),
  r('c24', 'a recovery retires the old instances at sequence zero', 'const finalSeq = backup.vector[o] ?? 0;', 'const finalSeq = 0;'),
  r('c25', 'a recovery retires the old instances without acknowledgement by itself', 'acked_by: host, acked_seq: finalSeq } });', 'acked_by: o, acked_seq: finalSeq } });'),
  r('c26', 'a recovery retires no old instance', "      const r = fp.emit({ kind: 'peer', entity: o, data: { state: 'retired'", "      const r = { status: 400 }; void { kind: 'peer', entity: o, data: { state: 'retired'"),
  r('c27', 'a recovery keeps the credentials active', "v.event.data?.state === 'active') {", "v.event.data?.state === 'never') {"),
  r('c28', 'a recovery revokes a credential into the same state', "{ ...v.event.data, state: 'revoked' } });", "{ ...v.event.data } });"),
  r('c29', 'a recovery records a different action', 'action: ACTIONS.recover, signer: true } } });', "action: ACTIONS.approve, signer: true } } });"),
  r('c30', 'a recovery gives the new peer no standing', "    fp.emit({ kind: 'peer', entity: host, data: { state: 'active', approval: { by, at: this.now, action: ACTIONS.recover, signer: true } } });\n", ''),
  
  // the package
  r('p1', 'a package checks no passphrase', "  if (sha(`${passphrase}:${pkg.body.package_id}`).slice(0, 16) !== pkg.check) return { status: 403, code: 'package_passphrase' };\n", ''),
  r('p2', 'a package checks no integrity', "  if (sha(canon(pkg.body)) !== pkg.digest) return { status: 409, code: 'package_tampered' };\n", ''),
  r('p3', 'a package lives through its last second', 'if (now >= pkg.body.expires_at) return', 'if (now > pkg.body.expires_at) return'),
  r('p4', 'a package never expires', "  if (now >= pkg.body.expires_at) return { status: 410, code: 'package_expired' };\n", ''),
  r('p5', 'a package lives a second less than it says', 'created_at: now, expires_at: now + PARAMS.package_ttl_s,', 'created_at: now, expires_at: now + PARAMS.package_ttl_s - 1,'),
  r('p6', 'an invitation from a package names an instance', 'inviting_instance: null, via:', "inviting_instance: 'peer-a', via:"),
  r('p7', 'an invitation from a package forgets the version', 'min_catalogue_version: p.catalogue_version, kind: null', 'min_catalogue_version: 1, kind: null'),
  // the world
  r('w1', 'the Deployment id is not derived from the genesis key', 'this.depId = deploymentIdOf(pub(this.genesisLabel));', "this.depId = deploymentIdOf(pub('G-other'));"),
  r('w2', 'the first chain link is not signed by the genesis key', 'const chain = [link(this.genesisLabel, rootLabel)];', "const chain = [link('G-other', rootLabel)];"),
  r('w3', 'a signer holds no root at the start', 'if (p.signer !== false) jp.rootLabel = rootLabel;', 'jp.rootLabel = null;'),
  r('w4', 'every peer holds the root at the start', 'if (p.signer !== false) jp.rootLabel = rootLabel;', 'jp.rootLabel = rootLabel;'),
  r('w5', 'a peer holds the recovery key', 'const first = Object.values(this.peers)[0];', "const first = Object.values(this.peers)[0]; first.rootLabel = this.genesisLabel;"),
  r('w6', 'the first peers are not recorded as active', "approval: { by: 'creation', at: 0, action: ACTIONS.create, signer: p.signer !== false } } });", "approval: { by: 'creation', at: 0, action: ACTIONS.create, signer: true } } });"),
  r('w7', 'a forged catalogue of another Deployment has the same id', "depId: deploymentIdOf(pub(g)), genesisLabel: g,", 'depId: this.depId, genesisLabel: g,'),
  r('w9', 'a joiner is attached without a link', '    this.fed.heal(peer.id, approverId);\n', ''),
  // the validator
  off('v1', 'the contract version of the profile is not compared', 'profile.version !== CONTRACT_VERSION'),
  off('v2', 'the parameters of the profile are not compared', '!same(profile.parameters, PARAMS)'),
  off('v3', 'the refusals of the profile are not compared', '!same(profile.refusals, REFUSALS)'),
  off('v4', 'the code alphabet of the profile is not compared', 'profile.code.alphabet !== CODE_ALPHABET'),
  off('v5', 'the code pattern of the profile is not compared', 'profile.code.pattern !== CODE_PATTERN.source'),
  off('v6', 'the instance kinds of the profile are not compared', '!same(profile.instance_kinds, FULL_KINDS)'),
  off('v7', 'the actions of the profile are not compared', '!same(profile.actions, ACTIONS)'),
  v('v8', 'the moves of the profile are not compared', "if (!same(profile.moves.map((m) => [m.from_to, m.join, m.proxy, m.retire, m.note]), Object.entries(MOVES).map(([k, m]) => [k.replace('>', ' to '), m.join, m.proxy, m.retire, m.note]))) fail(", 'if (false) fail('),
  off('v9', 'a contract the profile builds on need not exist', '!existsSync(v)'),
  off('v10', 'a repeated rule id is accepted', 'ruleIds.has(r.id)'),
  v('v11', 'a decision citing no rule is accepted', 'if (!ruleIds.has(r)) fail(`decision ${d.id}', 'if (false) fail(`decision ${d.id}'),
  off('v13', 'a recommendation that is no option is accepted', '!d.options.includes(d.recommendation)'),
  off('v14', 'a draft that is no option is accepted', '!d.drafted_as || !d.options.includes(d.drafted_as)'),
  off('v15', 'a draft that is not the first option is accepted', 'd.drafted_as !== d.options[0]'),
  v('v16', 'an open choice citing no rule is accepted', 'if (!ruleIds.has(r)) fail(`open choice ${d.id} cites', 'if (false) fail(`open choice ${d.id} cites'),
  v('v17', 'a decided entry citing no rule is accepted', 'for (const d of profile.decided) for (const r of d.rules) if (!ruleIds.has(r)) fail(', 'for (const d of profile.decided) for (const r of d.rules) if (false) fail('),
  off('v18', 'a golden document that fails its schema is accepted', '!validators[name](doc)'),
  off('v19', 'a missing golden document is accepted', '!ex.golden[name]'),
  off('v20', 'a document the schema accepts is listed as refused', 'validators[d.schema](d.doc)'),
  off('v21', 'a README that does not reference a file is accepted', '!readme.includes(`\\`${f}\\``)'),
  off('v22', 'a README that does not state a rule is accepted', '!readme.includes(`\\`${r.id}\\``)'),
  v('v23', 'a README that does not state a decision is accepted', 'if (!readme.includes(`\\`${d.id}\\``)) fail(`README.md does not state the decision', 'if (false) fail(`README.md does not state the decision'),
  off('v24', 'a README that does not state a refusal is accepted', '!readme.includes(`\\`${r}\\``)'),
  off('v25', 'a README with no open-choices section is accepted', '!/## Open choices for the owner\\n\\n/.test(readme)'),
  v('v26', 'a README that leaves out an open choice is accepted', 'if (!readme.includes(d.question)) fail(`README.md does not state the open choice', 'if (false) fail(`README.md does not state the open choice'),
  off('v27', 'a README that leaves out an option is accepted', '!readme.includes(o)'),
  v('v28', 'a README that does not name an open choice is accepted', 'if (!readme.includes(`\\`${d.id}\\``)) fail(`README.md does not name', 'if (false) fail(`README.md does not name'),
  off('v29', 'a README that does not say the choices are queued is accepted', "profile.open_choices.length && !/queued for the owner/i.test(readme)"),
  off('v30', 'a README that leaves out the answer of a decision is accepted', '!readme.includes(`"${d.answer}"`) || !readme.includes(d.question)'),
  off('v31', 'a case file of another contract version is accepted', 'doc.contract !== `mecon-join-recovery/${profile.version}`'),
  off('v32', 'a repeated case id is accepted', 'seen.has(c.id)'),
  v('v33', 'a case citing no rule is accepted', 'if (!ruleIds.has(r)) fail(`${c.id} cites', 'if (false) fail(`${c.id} cites'),
  off('v34', 'a rule no case cites is accepted', '!cited.has(r)'),
  off('v35', 'a refusal no case asserts is accepted', '!asserted.has(x)'),
  off('v36', 'fewer than 25 cases are accepted', 'caseCount < 25'),
  v('v37', 'a refusal asserted in an expectation is not counted', 'for (const x of strings(s.expect ?? {})) if (refusalSet.has(x)) asserted.add(x);', ''),
  v('v38', 'a replay that mismatches is not reported', 'for (const m of replayed) fail(m);', ''),
  v('v39', 'a step that asserts nothing is accepted', 'if (!ACTION_ONLY.has(st.do)) errors.push(', 'if (false) errors.push('),
  v('v40', 'a case that ends on a step that asserts nothing is accepted', "if (!c.steps[c.steps.length - 1].expect) errors.push(", 'if (false) errors.push('),
  v('v41', 'a wrong expectation is accepted', '} else if (!subset(st.expect, r)) errors.push(', '} else if (false) errors.push('),
  v('v42', 'an unknown step is accepted', "default: errors.push(`${at(i, st)}: unknown step`); return;", 'default: return;'),
  v('v43', 'a pairing code in a log is accepted', 'for (const code of issued) if (text.includes(code)) errors.push(', 'for (const code of issued) if (false) errors.push('),
  v('v44', 'a root key in a log is accepted', "if (text.includes('secret_label')) errors.push(", 'if (false) errors.push('),
  v('v45', 'a Proxy for an instance that is not a Local Backend is accepted', "if (e.kind === 'proxy' && !p.doc.endpoints.some((o) => o.kind === 'local' && o.instance_id === e.instance_id)) errors.push(", "if (false) errors.push("),
  v('v46', 'a wiped peer that holds data is accepted', 'if (p.wiped && (p.fed.log.length || p.rootLabel !== null || p.doc !== null || p.auth !== null)) errors.push(', 'if (false) errors.push('),
  v('v47', 'the invariants are not run', '    invariants(at(i, st));', ''),
  v('v48', 'an issue-style number is accepted', "if (/#\\d+/.test(text)) fail(", 'if (false) fail('),
  v('v49', 'a private name is accepted', 'if (PRIVATE_NAMES.test(text)) fail(', 'if (false) fail('),
  v('v50', 'a host name that is not reserved is accepted', '&& !HOST_OK.test(h)) fail(', '&& false) fail('),
  v('v51', 'a literal token is accepted', "if (/Bearer (?!<token>)[A-Za-z0-9._~-]{8,}/.test(text)) fail(", 'if (false) fail('),
  v('v52', 'the case schema is not checked', "if (!caseSchema(doc)) { fail(", "if (false) { fail("),
  v('v53', 'a profile that fails its schema is accepted', "if (!ajv.compile(readJson('profile.schema.json'))(profile)) { fail(", 'if (false) { fail('),
  v('v54', 'a README is not scanned', "scan('README.md', readme, fail);", ''),
  v('v55', 'the examples are not scanned', "scan('fixtures/examples.json', JSON.stringify(ex), fail);", ''),
  v('v56', 'the profile is not scanned', "scan('profile.json', JSON.stringify(profile), fail);", ''),
  v('v57', 'a case file is not scanned', 'scan(`cases/${f}`, JSON.stringify(doc), fail);', ''),
  v('v58', 'a sealed value can be listed as a recipient of a code', "code_sent_to: [...j.codeSentTo] };\n        break;\n      }\n      case 'present'", "};\n        break;\n      }\n      case 'present'"),
  r('o1', 'a recovery runs with any passphrase', "    if (passphrase !== this.owner.passphrase) return { status: 403, code: 'recovery_passphrase_wrong' };\n", ''),
  r('o2', 'a recovery runs with no passphrase', 'if (passphrase !== this.owner.passphrase) return', 'if (passphrase !== undefined && passphrase !== this.owner.passphrase) return'),
  r('o3', 'a recovery records another name', 'const by = holder;', "const by = 'x';"),
  r('o4', 'a recovery asks for the passphrase before it asks for the key', "    if (key === null || key === undefined) return { status: 403, code: 'recovery_key_required' };\n    if (passphrase !== this.owner.passphrase) return { status: 403, code: 'recovery_passphrase_wrong' };", "    if (passphrase !== this.owner.passphrase) return { status: 403, code: 'recovery_passphrase_wrong' };\n    if (key === null || key === undefined) return { status: 403, code: 'recovery_key_required' };"),
  // round two: the approval binds the key, hello is limited, the recovered catalogue is numbered and marked
  r('fp1', 'an approval needs no fingerprint', "    if (typeof fingerprint !== 'string' || fingerprint === '') return { status: 400, code: 'fingerprint_required' };\n", ''),
  r('fp2', 'a fingerprint that is not the presenter\'s approves', "    if (normFingerprint(fingerprint) !== rec.fingerprint) { rec.state = 'rejected'; return { status: 403, code: 'fingerprint_mismatch' }; }\n", ''),
  r('fp3', 'a mismatch leaves the join pending', "{ rec.state = 'rejected'; return { status: 403, code: 'fingerprint_mismatch' }; }", "{ return { status: 403, code: 'fingerprint_mismatch' }; }"),
  r('fp4', 'a fingerprint is compared as typed', 'normFingerprint(fingerprint) !== rec.fingerprint', 'fingerprint !== rec.fingerprint'),
  r('fp5', 'a fingerprint is 32 bits', ".digest('hex').slice(0, 16).toUpperCase()", ".digest('hex').slice(0, 8).toUpperCase()"),
  r('fp6', 'the presenter is shown no fingerprint', "state: 'pending', fingerprint: rec.fingerprint };", "state: 'pending' };"),
  r('fp7', 'the approval record leaves out the fingerprint', 'signer: isSigner, fingerprint: rec.fingerprint };', 'signer: isSigner };'),
  r('fp8', 'a fingerprint typed in lower case is refused', "String(f ?? '').toUpperCase()", "String(f ?? '')"),
  r('fp9', 'a fingerprint is of the instance id, not the key', 'fingerprint: fingerprintOf(req.instance_key),', 'fingerprint: fingerprintOf(pub(`ik:${req.instance_id}`) + "x"),'),
  r('l1', 'a source may make 21 hellos a minute', 'seen.length >= PARAMS.hello_per_min', 'seen.length > PARAMS.hello_per_min'),
  r('l2', 'a minute is sixty-one seconds', 'this.now() - t < 60)', 'this.now() - t <= 60)'),
  r('l3', 'a hello is not counted', '    this.helloLog.set(req.source ?? req.audience, [...seen, this.now()]);\n', ''),
  r('l4', 'hellos are not limited', 'if (seen.length >= PARAMS.hello_per_min) {', 'if (false) {'),
  r('n1', 'the recovered version is one above the backup', '(backup?.catalogue.version ?? 0) + PARAMS.recovery_version_step', '(backup?.catalogue.version ?? 0) + 1'),
  r('n2', 'the owner\'s floor is ignored', ', floor ?? 0);', ', 0);'),
  r('n3', 'the recovered version is the lower of the two', 'Math.max((backup?.catalogue.version', 'Math.min((backup?.catalogue.version'),
  r('n4', 'the recovery record is signed by another key', "signature: sign(key, { deployment_id: depId, root_key: pub(rootLabel), version, at: this.now }) };", "signature: sign('G-other', { deployment_id: depId, root_key: pub(rootLabel), version, at: this.now }) };"),
  r('n5', 'the recovered catalogue carries no marker', ', recovery: { at: this.now, record } });', ' });'),
  r('n6', 'a new version drops the marker', 'recovery: doc.recovery });\n    this.doc = next;', '});\n    this.doc = next;'),
  r('n7', 'a marker that names another root is accepted', "m.record.root_key === doc.root_chain[0]?.to &&", 'true &&'),
  r('n8', 'a marker above the catalogue\'s version is accepted', 'doc.version >= m.record.version', 'true'),
  r('n9', 'a marker is not checked against the genesis key', 'verifySig(doc.genesis_key, { deployment_id: doc.deployment_id, root_key: m.record.root_key', 'verifySig(doc.root_key, { deployment_id: doc.deployment_id, root_key: m.record.root_key'),
  r('n10', 'a newcomer enrols against a marker that does not verify', "    if (!recoveryMarkerOk(r.doc)) return { status: 0, code: 'catalogue_rejected', reason: 'bad_recovery_marker' };\n", ''),
  r('n11', 'a client drops no catalogue whose marker fails', "    if (!recoveryMarkerOk(c.doc)) { dropped.push", "    if (false) { dropped.push"),
  r('n12', 'a client does not prefer a recovery', 'const pool = marked.length ? marked : ok;', 'const pool = ok;'),
  r('n13', 'a client takes the first of two recoveries', '|| (b.doc.version - a.doc.version);', '|| 0;'),
  r('n14', 'a client takes the lower of two versions', '|| (b.doc.version - a.doc.version);', '|| (a.doc.version - b.doc.version);'),
  r('n15', 'a client takes the earlier of two recoveries', '((b.doc.recovery?.at ?? 0) - (a.doc.recovery?.at ?? 0))', '((a.doc.recovery?.at ?? 0) - (b.doc.recovery?.at ?? 0))'),  // the devices' authority: the root key is the DAK
  r('d1', 'a set may list nine members', 'authority_max_members: 8,', 'authority_max_members: 9,'),
  r('d2', 'a set may list seventeen revoked ids', 'authority_max_revoked: 16,', 'authority_max_revoked: 17,'),
  r('d3', 'a peer keeps nine statements', 'authority_window: 8,', 'authority_window: 9,'),
  r('d4', 'the firmware deployment id keeps dep_', 'export const fwDeploymentId = (depId) => depId.slice(4);', 'export const fwDeploymentId = (depId) => depId;'),
  r('d5', 'a manager id is the second half of the key hash', "digest('hex').slice(0, 32);\n/** What a firmware signature covers", "digest('hex').slice(32, 64);\n/** What a firmware signature covers"),
  r('d6', 'a domain is not separated from its text', 'export const signedBytes = (domain, text) => `${domain}\\u0000${text}`;', 'export const signedBytes = (domain, text) => `${domain}${text}`;'),
  r('d7', 'the set text puts the revision before the epoch', 'v: 1, deployment_id: deploymentId, authority_epoch: epoch, authority_revision: revision,', 'v: 1, deployment_id: deploymentId, authority_revision: revision, authority_epoch: epoch,'),
  r('d8', 'a statement skips an epoch', 'to_epoch: fromEpoch + 1,', 'to_epoch: fromEpoch + 2,'),
  r('d9', 'a statement is signed by the new root', 'sig: signDomain(fromLabel, DOMAINS.dakrot, text), from_key', 'sig: signDomain(toLabel, DOMAINS.dakrot, text), from_key'),
  r('d10', 'a statement is signed under the set\'s domain', 'DOMAINS.dakrot, text), from_key', 'DOMAINS.authset, text), from_key'),
  r('d11', 'a kept statement names the new root as the one it continues', 'from_key: hexOf(pub(fromLabel)) };', 'from_key: hexOf(pub(toLabel)) };'),
  r('d12', 'every member is admitted again at each set', 'prevMembers.find((m) => m.instance_id === id)?.admitted_revision ?? revision', 'revision'),
  r('d14', 'a set carries the oldest sixteen revoked ids', 'revoked: register.slice(-PARAMS.authority_max_revoked) });', 'revoked: register.slice(0, PARAMS.authority_max_revoked) });'),
  r('d15', 'a set is signed under the statement\'s domain', 'authority_set_sig: signDomain(signer, DOMAINS.authset, text)', 'authority_set_sig: signDomain(signer, DOMAINS.dakrot, text)'),
  r('d16', 'a set\'s revision is not the catalogue version', 'epoch, revision: doc.version, issuedAt: now,', 'epoch, revision: doc.version + 1, issuedAt: now,'),
  r('d17', 'a revoked manager is registered twice', 'map((k) => world.managerIdOf(k)).filter((m) => !prev.revocation_register.includes(m));', 'map((k) => world.managerIdOf(k));'),
  r('d18', 'a rotation does not move the epoch', '    epoch += 1;\n  }\n  const members = membersFor', '  }\n  const members = membersFor'),
  r('d19', 'a peer keeps every statement', '.slice(-PARAMS.authority_window);\n    epoch += 1;', ';\n    epoch += 1;'),
  r('d20', 'every catalogue version makes a new set', 'if (!rotatedFrom && JSON.stringify(members)', 'if (false && JSON.stringify(members)'),
  r('d22', 'a removal looks for the revoked key in the new catalogue', 'const keyOf = new Map(prevDoc.endpoints', 'const keyOf = new Map(doc.endpoints'),
  r('d23', 'the set after a rotation is signed by the old root', 'signer: rootLabel, rotatedFrom: rotate ? before : null', 'signer: before, rotatedFrom: rotate ? before : null'),
  r('d24', 'a rotation makes no statement', 'rotatedFrom: rotate ? before : null', 'rotatedFrom: null'),
  r('d25', 'the seal is not bound to the epoch', ', epochBytes(env.authority_epoch)]);', ']);'),
  r('d26', 'the seal is not bound to the root', "const sealAad = (env) => Buffer.concat([sealContext(env), Buffer.from(env.root_key, 'base64url')]);", 'const sealAad = (env) => sealContext(env);'),
  r('d27', 'the seal salt leaves out the recipient', 'Buffer.concat([ephRaw, recipientRaw])', 'ephRaw'),
  r('d28', 'the seal opens with any key', 'const own = x25519Private(recoveryLabel);', "const own = x25519Private('G');"),
  r('d29', 'every seal uses one ephemeral key', "const eph = x25519Private(nonceSource, 'ephemeral');", "const eph = x25519Private('one', 'ephemeral');"),
  // the fake device: the firmware's checks
  r('e1', 'a device applies nine statements', '    if (rotations.length > PARAMS.authority_window) return { error: \'untrusted_authority_key\' };\n', ''),
  r('e2', 'a statement from another epoch is applied', 'if (s.from_epoch !== epoch || ', 'if ('),
  r('e3', 'a statement that skips an epoch is applied', 's.to_epoch !== epoch + 1 || ', ''),
  r('e4', 'a statement is not verified', ' || !verifyDomain(b64Of(dak), DOMAINS.dakrot, st.rotation, st.sig)) return', ') return'),
  r('e5', 'a statement of another Deployment is applied', "      if (s.deployment_id !== rec.deployment_id) return { error: 'wrong_deployment' };\n      if (s.from_epoch", '      if (s.from_epoch'),
  r('e6', 'a set is not verified', "    if (!verifyDomain(b64Of(dak), DOMAINS.authset, text, sig)) return { error: 'bad_authority_signature' };\n", ''),
  r('e7', 'a device takes nine members', 'm.length > PARAMS.authority_max_members ||', ''),
  r('e8', 'a device takes seventeen revoked ids', 'rv.length > PARAMS.authority_max_revoked ||', ''),
  r('e9', 'a revoked id may be a member', ' || rv.includes(x.instance_id))', ')'),
  r('e10', 'two members may share six bytes', 'new Set(m.map((x) => x.instance_id.slice(0, 12))).size !== m.length', 'new Set(m.map((x) => x.instance_id)).size !== m.length'),
  r('e11', 'two members may share a key', ' || new Set(m.map((x) => x.public_key)).size !== m.length', ''),
  r('e12', 'a member may be admitted after the set\'s revision', ' || x.admitted_revision > s.authority_revision', ''),
  r('e13', 'a set of another Deployment is taken', "    if (s.deployment_id !== rec.deployment_id) return { error: 'wrong_deployment' };\n    if (s.authority_epoch", '    if (s.authority_epoch'),
  r('e14', 'a set of another epoch is taken', "    if (s.authority_epoch !== epoch) return { error: 'untrusted_authority_key' };\n", ''),
  r('e15', 'an older set is taken', "    if (s.authority_revision < rec.revision) return { error: 'stale_revision' };\n", ''),
  r('e16', 'another set of the same revision is a duplicate', "text === rec.set ? { duplicate: true } : { error: 'bad_authority_set' }", '{ duplicate: true }'),
  r('e17', 'a new member may carry an old revision', 'x.admitted_revision <= rec.revision)', 'false)'),
  r('e18', 'a held member\'s revision may be lowered', 'held ? x.admitted_revision < held.admitted_revision :', 'held ? false :'),
  r('e19', 'a revoked manager is reported unknown', "this.record.revoked.includes(managerId) ? 'issuer_revoked'", "false ? 'issuer_revoked'"),
  r('e20', 'a factory reset keeps the record', 'factoryReset() { this.record = null; }', 'factoryReset() { }'),
  r('e21', 'a first provisioning is taken over BLE', "if (this.record || via !== 'cable')", 'if (this.record)'),
  r('e22', 'an enrolled device is provisioned again unsigned', "if (this.record || via !== 'cable')", "if (via !== 'cable')"),
  r('e23', 'a device takes an epoch past 2^31', ' || s.authority_epoch > 2 ** 31', ''),
  r('e24', 'a device takes revision zero', ' || s.authority_revision < 1', ''),
  r('e25', 'a device takes a key that is not hex', '!hex(x.public_key, 64) || ', ''),
  // the peers' side
  r('f1', 'a revoked key is admitted again', "    if (this.auth.revocation_register.includes(this.world.managerIdOf(req.instance_key))) return { status: 409, code: 'key_in_use' };\n", ''),
  r('f2', 'a manager id is compared whole', 'm.instance_id.slice(0, 12) === managerId.slice(0, 12)', 'm.instance_id === managerId'),
  r('f3', 'a manager id is compared on five bytes', 'm.instance_id.slice(0, 12) === managerId.slice(0, 12)', 'm.instance_id.slice(0, 10) === managerId.slice(0, 10)'),
  r('f4', 'a refresh takes a set the root did not sign', 'if (src.auth && verifyDomain(doc.root_key, DOMAINS.authset, src.auth.authority_set, src.auth.authority_set_sig) &&', 'if (src.auth &&'),
  r('f5', 'a refresh never takes the set', 'src.auth.authority_revision >= this.auth.authority_revision) this.auth = clone(src.auth);', 'src.auth.authority_revision >= this.auth.authority_revision) void 0;'),
  r('f6', 'a wipe keeps the set', '    this.doc = null;\n    this.auth = null;\n', '    this.doc = null;\n'),
  r('f7', 'a device is provisioned with the genesis key as its DAK', 'dak: hexOf(this.doc.root_key), authority_epoch', 'dak: hexOf(this.doc.genesis_key), authority_epoch'),
  r('f8', 'an update sends from a statement it does not hold', 'behind <= PARAMS.authority_window && from >= 0 &&', 'behind <= PARAMS.authority_window &&'),
  r('f9', 'an update at the same epoch does not check the root', 'behind === 0 ? held.dak === hexOf(this.doc.root_key) :', 'behind === 0 ? true :'),
  r('f10', 'an update does not check the root it continues', ' && this.auth.statements[from].from_key === held.dak', ''),
  r('f11', 'an update goes to a device of another Deployment', "    if (held.deployment_id !== fwDeploymentId(this.doc.deployment_id)) return { status: 403, code: 'foreign_deployment' };\n", ''),
  r('f12', 'a backup is made without the root', "    if (!p.canSign()) return { status: 403, code: 'root_not_held' };\n    const origins", '    const origins'),
  r('f13', 'a recovery takes a sealed root that does not open', 'if (backup && (!oldRoot ||', 'if (backup && (false ||'),
  r('f14', 'a recovery takes a sealed root of another epoch', 'backup.sealed_root.authority_epoch !== backup.device_authority.authority_epoch || ', ''),
  r('f15', 'a recovery takes a sealed root that is not the catalogue\'s', ' || backup.sealed_root.root_key !== backup.catalogue.root_key)', ')'),
  r('f16', 'a recovered set stays at the backup\'s epoch', 'epoch: old.authority_epoch + 1,', 'epoch: old.authority_epoch,'),
  r('f17', 'a recovery keeps every statement', 'old.authority_epoch, this.now)].slice(-PARAMS.authority_window);', 'old.authority_epoch, this.now)];'),
  r('f18', 'a recovery revokes no old manager', 'register: [...old.revocation_register, ...fresh]', 'register: [...old.revocation_register]'),
  r('f19', 'a recovery from the key alone starts at epoch 2', 'epoch: 1, members, register: [], statements: []', 'epoch: 2, members, register: [], statements: []'),
  r('f20', 'the recovery statement is signed by the new root', 'rotationOf(oldRoot, rootLabel,', 'rotationOf(rootLabel, rootLabel,'),
  r('f21', 'a recovery from the key alone says the devices move', 'devices_movable: Boolean(oldRoot)', 'devices_movable: true'),
  r('f22', 'the instances revoked before are not registered', "register: (spec.revoked ?? []).map((id) => this.managerIdOf(pub(`ik:${id}`)))", 'register: []'),
  r('f23', 'a ground key is not ground', 'managerIdOf(key) { return this.grind.get(key) ?? managerIdOf(key); }', 'managerIdOf(key) { return managerIdOf(key); }'),
  r('f24', 'a recovered peer keeps the old root', '    jp.rootLabel = rootLabel;\n    jp.auth', '    jp.rootLabel = oldRoot ?? rootLabel;\n    jp.auth'),
  v('vd1', 'a set not signed by its catalogue\'s root passes', 'if (!verifyDomain(p.doc.root_key, DOMAINS.authset, p.auth.authority_set, p.auth.authority_set_sig)) errors.push', 'if (false) errors.push'),
  v('vd2', 'a set that does not list its catalogue\'s instances passes', 'if (JSON.stringify(set.members.map((m) => m.instance_id).sort()) !== JSON.stringify(listed)) errors.push', 'if (false) errors.push'),
  v('vd3', 'a set of another epoch passes', 'if (set.deployment_id !== fwDeploymentId(p.doc.deployment_id) || set.authority_epoch !== p.auth.authority_epoch) errors.push', 'if (false) errors.push'),
  v('vd4', 'a wiped peer may keep its set', ' || p.auth !== null)) errors.push', ')) errors.push'),
  v('vd5', 'sealed roots are not checked against their schema', "    sealed_root: compile('device-authority.schema.json', 'sealed_root'),\n", ''),
];

// On a pull request (MUTATION_BASE set) only the mutants on changed lines run; otherwise every mutant does.
const SELECTED = selectChanged(MUTANTS, {
  fileOf: (m) => repoPath(m.file, ROOT),
  patternsOf: (m) => m.edits.map(([from]) => from),
  always: ['scripts/mutation-join-recovery.mjs', 'join-recovery-check.test.mjs', 'endpoint-discovery-reference.mjs'].map((p) => repoPath(p, ROOT)),
});
if (SELECTED.length === 0) { console.log('no mutants in the changed code; nothing to run'); process.exit(0); }

const WORKERS = Number(process.env.MUTATION_WORKERS ?? 4);

/** Runs the test file in a directory; returns the names of the tests that failed. */
const runTests = makeTestRunner('join-recovery-check.test.mjs');

// Each worker owns a copy of the contracts directory, so the real files are never edited and a killed run leaves nothing behind.
const copies = Array.from({ length: WORKERS }, (_, k) => {
  const dir = mkdtempSync(join(tmpdir(), `mut-jr-${k}-`));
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
