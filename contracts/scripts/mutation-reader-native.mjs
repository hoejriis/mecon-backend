#!/usr/bin/env node
/**
 * Mutation check for the Reader API native coverage credentials: the reference Backend (reader-native-reference.mjs), the
 * validator that executes the cases (validate-reader-native.mjs), the published OpenAPI document, the world and the
 * cases. A check that nothing catches when broken proves nothing, so each rule is broken once.
 * Run from contracts/:   node scripts/mutation-reader-native.mjs
 *
 * It runs the unmutated tests first as a control and aborts if they fail. Each mutant then breaks one rule in the
 * source (the pattern must occur exactly once), in a private copy of this directory, and runs
 * `node --test reader-native-check.test.mjs`. A mutant counts as killed only when the run names at least one failing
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
const R = 'reader-native-reference.mjs';
const V = 'validate-reader-native.mjs';
const API = 'reader-api/v1/openapi.yaml';
const WORLDS = 'reader-api/v1/cases/worlds.json';
const CASES = 'reader-api/v1/cases/native.json';
const m = (id, description, file, ...edits) => ({ id, description, file, edits });

/** @type {Array<{id:string, description:string, file:string, edits:Array<[string,string]>}>} */
const MUTANTS = [
  // native-own
  m('a1', "another account's source is found", R, ['this.sources.find((s) => s.owner === user && s.id === id)', 'this.sources.find((s) => s.id === id)']),
  m('a2', "another account's sources are listed", R, ['const items = this.sources.filter((s) => s.owner === user).sort(', 'const items = this.sources.slice().sort(']),
  m('a3', 'the list is oldest first', R, ['b.seq - a.seq', 'a.seq - b.seq']),
  m('a4', "another account's source is 403, not 404", R, ["return s ? ok(200, this.sourceBody(s)) : err(404, 'not_found');", "return s ? ok(200, this.sourceBody(s)) : err(403, 'forbidden');"]),
  m('a5', "a credential can be revoked through another source", R, ['const c = s?.credentials.find((x) => x.id === req.path?.credential_id);', 'const c = this.sources.flatMap((x) => x.credentials).find((x) => x.id === req.path?.credential_id);']),
  m('a6', 'the newest credential is listed last', R, ['src.credentials.unshift(c);', 'src.credentials.push(c);']),
  // native-issue
  m('b1', 'a source is listed with the scope fleet', R, ["return { source_id: s.id, scope: 'user',", "return { source_id: s.id, scope: 'fleet',"]),
  m('b2', 'a creation answers 200', R, ["return ok(201, { source_id: src.id, credential: { id: c.id,", "return ok(200, { source_id: src.id, credential: { id: c.id,"]),
  m('b3', 'the label is dropped', R, ['label: b.label ?? null,', 'label: null,']),
  m('b4', 'a creation takes any member', R, ['Object.keys(b).some((k) => !known.includes(k)) || ', '']),
  m('b5', 'a label of any length is accepted', R, ["(b.label !== undefined && !(typeof b.label === 'string' && b.label.length >= 1 && b.label.length <= 64))", "(b.label !== undefined && typeof b.label !== 'string')"]),
  m('b6', 'a credential has an expiry', R, ["const c = { id: this.mint('ccr_', 12), value: this.mint('mcc_', 48), created_at: NOW, expires_at: null,", "const c = { id: this.mint('ccr_', 12), value: this.mint('mcc_', 48), created_at: NOW, expires_at: NOW,"]),
  m('b7', 'a new source starts with a consent record', R, ["state: 'active', consent: null, credentials: [], stored: 0 };", "state: 'active', consent: { source_id: 'src_0123456789abcdef', granted_by: 'x', granted_at: NOW_S, notice_version: 'n', scope: 'deployment_storage' }, credentials: [], stored: 0 };"]),
  m('b8', 'a source is owned by nobody in particular', R, ['const src = { id: `src_${this.mint(\'\', 16)}`, owner: user,', 'const src = { id: `src_${this.mint(\'\', 16)}`, owner: \'dora\',']),
  // native-once
  m('c1', 'a replay carries the value', R, ['refBody(held) { return ok(200, { source_id: held.source.id, credential: this.credentialBody(held.credential) }); }', 'refBody(held) { return ok(200, { source_id: held.source.id, credential: { ...this.credentialBody(held.credential), value: held.credential.value } }); }']),
  m('c2', 'every credential shown carries its value', R, ['expires_at: c.expires_at, state: c.state, revoked_at: c.revoked_at }; }', 'expires_at: c.expires_at, state: c.state, revoked_at: c.revoked_at, value: c.value }; }']),
  m('c3', 'every credential has the same value', R, ["value: this.mint('mcc_', 48)", "value: `mcc_${'0'.repeat(48)}`"]),
  m('c4', 'the invariant lets a value leak', R, ["if (a.text.includes(i.value) && a.status !== 201) out.push(`a ${a.operation} answer (${a.status}) carries a credential value`);", '']),
  m('c5', 'the invariant lets a value be issued twice or never', R, ['if (i.answers !== 1) out.push(', 'if (false) out.push(']),
  // native-idempotent
  m('i1', 'a creation is never replayed', R, ["    const fingerprint = `${req.operation}|${JSON.stringify(b)}`;\n    const held = this.keys.get(`${user}|${key}`);\n    if (held) return held.fingerprint === fingerprint ? this.refBody(held) : err(409, 'conflict');\n", "    const fingerprint = `${req.operation}|${JSON.stringify(b)}`;\n"]),
  m('i2', 'a creation key with another request replays the first answer', R, ["err(409, 'conflict');\n    const src = {", "err(409, 'conflict') && this.refBody(held);\n    const src = {"]),
  m('i3', 'creation keys are not scoped to the caller', R, ["const fingerprint = `${req.operation}|${JSON.stringify(b)}`;\n    const held = this.keys.get(`${user}|${key}`);", "const fingerprint = `${req.operation}|${JSON.stringify(b)}`;\n    const held = this.keys.get(key);"], ['this.keys.set(`${user}|${key}`, { fingerprint, source: src, credential: c });', 'this.keys.set(key, { fingerprint, source: src, credential: c });']),
  m('i4', 'a creation needs no key', R, ["    if (!id128(key)) return err(422, 'invalid');\n    const b = req.body;", '    const b = req.body;']),
  m('i5', 'a rotation of a retired source records its key', R, ["    if (s.state === 'retired') return err(409, 'source_retired');\n    // One operation", "    if (s.state === 'retired') { this.keys.set(`${user}|${key}`, { fingerprint, source: s, credential: s.credentials[0] }); return err(409, 'source_retired'); }\n    // One operation"]),
  m('i6', 'a replay shows the credential as active', R, ['refBody(held) { return ok(200, { source_id: held.source.id, credential: this.credentialBody(held.credential) }); }', "refBody(held) { return ok(200, { source_id: held.source.id, credential: { ...this.credentialBody(held.credential), state: 'active', revoked_at: null } }); }"]),
  m('i7', 'a replay answers 201', R, ['refBody(held) { return ok(200,', 'refBody(held) { return ok(201,']),
  m('i8', 'a rotation needs no key', R, ["    if (!id128(key)) return err(422, 'invalid');\n    const s = this.own(user, req.path?.source_id);\n    if (!s) return err(404, 'not_found');\n    const fingerprint", "    const s = this.own(user, req.path?.source_id);\n    if (!s) return err(404, 'not_found');\n    const fingerprint"]),
  m('i9', 'a rotation key with another request replays the first answer', R, ["err(409, 'conflict');\n    if (s.state === 'retired')", "err(409, 'conflict') && this.refBody(held);\n    if (s.state === 'retired')"]),
  m('i10', 'a rotation is never replayed', R, ["    const fingerprint = `${req.operation}|${s.id}`;\n    const held = this.keys.get(`${user}|${key}`);\n    if (held) return held.fingerprint === fingerprint ? this.refBody(held) : err(409, 'conflict');\n", "    const fingerprint = `${req.operation}|${s.id}`;\n"]),
  // native-consent
  m('n1', 'an upload before consent is accepted', R, ["    else if (!found.source.consent) Object.assign(rec, { status: 403, code: 'consent_required', stored: 0 });\n", '']),
  m('n2', 'an upload after a withdrawal is accepted', R, ["    else if (found.source.consent.withdrawn_at !== undefined) Object.assign(rec, { status: 403, code: 'consent_withdrawn', stored: 0 });\n", '']),
  m('n3', 'a consent for another scope is accepted', R, ["b.notice_version.length <= 64) || b.scope !== 'deployment_storage') return err(422, 'invalid');", 'b.notice_version.length <= 64)) return err(422, \'invalid\');']),
  m('n4', 'a consent need not name its notice', R, [" || !(typeof b.notice_version === 'string' && b.notice_version.length >= 1 && b.notice_version.length <= 64)", '']),
  m('n5', 'a consent takes any member', R, [" || Object.keys(b).some((k) => !['notice_version', 'scope'].includes(k))", '']),
  m('n6', 'the consent names the source as its holder', R, ['granted_by: this.userId(user),', 'granted_by: s.id,']),
  m('n7', 'a repeated consent records a new notice', R, ["    if (s.consent && s.consent.withdrawn_at === undefined) return ok(200, structuredClone(s.consent));\n", '']),
  m('n8', 'a retired source takes a new consent', R, ["    if (s.state === 'retired') return err(409, 'source_retired');\n    if (s.consent && s.consent.withdrawn_at === undefined)", '    if (s.consent && s.consent.withdrawn_at === undefined)']),
  m('n9', 'the consent time is not an integer', R, ['granted_at: NOW_S, notice_version', 'granted_at: NOW, notice_version']),
  m('n10', 'a new consent keeps the old withdrawal', R, ['s.consent = { source_id: s.id, granted_by', 's.consent = { ...s.consent, source_id: s.id, granted_by']),
  m('n11', 'a consent on a retired source is checked before the body', R, ["    const b = req.body;\n    if (b === null || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).some((k) => !['notice_version', 'scope']", "    if (s.state === 'retired') return err(409, 'source_retired');\n    const b = req.body;\n    if (b === null || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).some((k) => !['notice_version', 'scope']"]),
  m('n12', 'the upload checks consent before revocation', R, ["    else if (found.credential.state !== 'active') Object.assign(rec, { status: 401, code: 'credential_revoked', stored: 0 });\n    else if (!found.source.consent) Object.assign(rec, { status: 403, code: 'consent_required', stored: 0 });", "    else if (!found.source.consent) Object.assign(rec, { status: 403, code: 'consent_required', stored: 0 });\n    else if (found.credential.state !== 'active') Object.assign(rec, { status: 401, code: 'credential_revoked', stored: 0 });"]),
  // native-withdraw
  m('w1', 'a withdrawal without deletion retires the source', R, ['if (b.with_deletion) { s.consent.withdrawn_with_deletion = true;', 'if (true) { s.consent.withdrawn_with_deletion = true;']),
  m('w2', 'a withdrawal with deletion does not retire the source', R, ['s.consent.withdrawn_with_deletion = true; this.retire(s); }', 's.consent.withdrawn_with_deletion = true; }']),
  m('w3', 'retiring a source leaves its credentials active', R, ["    for (const c of src.credentials) if (c.state === 'active') { this.record(c, 'revoked'); c.revoked_at = NOW; }\n", '']),
  m('w4', 'retiring a source keeps its records', R, ["    src.state = 'retired';\n    src.stored = 0;", "    src.state = 'retired';"]),
  m('w5', 'a retirement is not reported', R, ["    if (src.state !== 'retired') this.retired.push(src.id);\n", '']),
  m('w6', 'a withdrawal of a never recorded consent is not refused', R, ["    if (!s.consent) return err(409, 'consent_not_recorded');\n", '']),
  m('w7', 'a plain withdrawal omits withdrawn_with_deletion', R, ['s.consent.withdrawn_at = NOW_S; s.consent.withdrawn_with_deletion = false; }', 's.consent.withdrawn_at = NOW_S; }']),
  m('w8', 'a withdrawal body of any shape is accepted', R, [" || typeof b.with_deletion !== 'boolean'", '']),
  m('w9', 'a withdrawal does not set withdrawn_at', R, ['s.consent.withdrawn_at = NOW_S; s.consent.withdrawn_with_deletion = false; }', 's.consent.withdrawn_with_deletion = false; }']),
  m('w10', 'a retirement is reported twice', R, ["    if (src.state !== 'retired') this.retired.push(src.id);", '    this.retired.push(src.id);']),
  // native-revoke
  m('v1', 'a revocation revokes nothing', R, ["    if (c.state === 'active') { this.record(c, 'revoked'); c.revoked_at = NOW; }\n    return ok(200, this.credentialBody(c));", '    return ok(200, this.credentialBody(c));']),
  m('v2', 'a revocation withdraws consent', R, ['    return ok(200, this.credentialBody(c));', '    s.consent = null;\n    return ok(200, this.credentialBody(c));']),
  m('v3', 'an upload ignores the revocation', R, ["    else if (found.credential.state !== 'active') Object.assign(rec, { status: 401, code: 'credential_revoked', stored: 0 });\n", '']),
  m('v4', 'a revoked credential is answered unauthenticated', R, ["{ status: 401, code: 'credential_revoked', stored: 0 }", "{ status: 401, code: 'unauthenticated', stored: 0 }"]),
  m('v5', 'an unknown value is answered credential_revoked', R, ["{ status: 401, code: 'unauthenticated', stored: 0 }", "{ status: 401, code: 'credential_revoked', stored: 0 }"]),
  m('v6', 'a revocation of an unknown credential is 200', R, ["    if (!c) return err(404, 'not_found');\n    if (c.state === 'active')", "    if (!c) return ok(200, { id: req.path?.credential_id, kind: 'native', created_at: NOW, expires_at: null, state: 'revoked', revoked_at: NOW });\n    if (c.state === 'active')"]),
  // native-rotate
  m('t1', 'a rotation keeps the previous credential active', R, ["    for (const c of s.credentials) if (c.state === 'active') { this.record(c, 'revoked'); c.revoked_at = NOW; }\n    const c = this.newCredential(s);", '    const c = this.newCredential(s);']),
  m('t2', 'a rotation resets the consent', R, ['    const c = this.newCredential(s);\n', '    const c = this.newCredential(s);\n    s.consent = null;\n']),
  m('t3', 'a retired source takes a rotation', R, ["    if (s.state === 'retired') return err(409, 'source_retired');\n    // One operation", '    // One operation']),
  m('t4', 'a rotation is checked for retirement before its key', R, ["    const fingerprint = `${req.operation}|${s.id}`;\n    const held = this.keys.get(`${user}|${key}`);\n    if (held) return held.fingerprint === fingerprint ? this.refBody(held) : err(409, 'conflict');\n    if (s.state === 'retired') return err(409, 'source_retired');", "    const fingerprint = `${req.operation}|${s.id}`;\n    if (s.state === 'retired') return err(409, 'source_retired');\n    const held = this.keys.get(`${user}|${key}`);\n    if (held) return held.fingerprint === fingerprint ? this.refBody(held) : err(409, 'conflict');"]),
  m('t5', 'a rotation looks for the source before its key is checked', R, ["    if (!id128(key)) return err(422, 'invalid');\n    const s = this.own(user, req.path?.source_id);\n    if (!s) return err(404, 'not_found');\n    const fingerprint", "    const s = this.own(user, req.path?.source_id);\n    if (!s) return err(404, 'not_found');\n    if (!id128(key)) return err(422, 'invalid');\n    const fingerprint"]),
  // native-session
  m('x1', 'a logout revokes the credentials', R, ['this.sessions.delete(client); res = { status: 204, body: null }; }', 'this.sessions.delete(client); for (const s of this.sources.filter((x) => x.owner === user)) this.retire(s); res = { status: 204, body: null }; }']),
  m('x2', 'a revoked session revokes the credentials', R, ["if (name === 'end-session') { this.sessions.delete(args.client); return; }", "if (name === 'end-session') { const u = this.sessions.get(args.client)?.user; for (const s of this.sources.filter((x) => x.owner === u)) this.retire(s); this.sessions.delete(args.client); return; }"]),
  m('x3', 'an agent token may write', R, ["    else if (write && session.kind === 'token') res = err(403, 'forbidden');\n", '']),
  m('x4', 'an agent token may not read', R, ["else if (write && session.kind === 'token') res = err(403, 'forbidden');", "else if (session.kind === 'token' && req.operation !== 'getSession') res = err(403, 'forbidden');"]),
  m('x5', 'an agent token session carries a CSRF token', R, ["if (session.kind === 'token') body.credential = 'agent_token'; else body.csrf_token =", "if (session.kind === 'token') body.credential = 'agent_token'; body.csrf_token ="]),
  m('x6', 'an agent token may log out', R, ["    else if (req.operation === 'logout' && session.kind === 'token') res = err(403, 'forbidden');\n", '']),
  // native-account
  m('y1', 'a deleted account keeps its credentials', R, ['    for (const src of this.sources.filter((x) => x.owner === user)) this.retire(src);\n', '']),
  m('y2', "a deleted account takes every account's sources with it", R, ['for (const src of this.sources.filter((x) => x.owner === user)) this.retire(src);', 'for (const src of this.sources) this.retire(src);']),
  m('y3', 'a deleted account keeps its sessions', R, ['    for (const [c, s] of [...this.sessions]) if (s.user === user) this.sessions.delete(c);\n', '']),
  m('y4', 'the invariant lets a deleted account keep an active source', R, ["if (this.deleted.has(s.owner) && (s.state !== 'retired' || s.credentials.some((c) => c.state === 'active'))) out.push(", 'if (false) out.push(']),
  // native-capability and the writes' guards
  m('k1', 'with the capability off the operations are still served', R, ["    else if (!this.on()) res = err(404, 'not_found');\n", '']),
  m('k2', 'the session never advertises the capability', R, ["caps.coverage_sources = this.on() ? 'available' : 'unavailable';", "caps.coverage_sources = 'unavailable';"]),
  m('k3', 'a draft 21 Backend advertises the capability', R, ['if (this.served) caps.coverage_sources =', 'caps.coverage_sources =']),
  m('k4', 'a write needs no CSRF token', R, ["    else if (write && session.kind === 'cookie' && ['wrong', 'absent'].includes(req.csrf)) res = err(403, 'csrf_failed');\n", '']),
  m('k5', 'a write from a foreign origin is accepted', R, ["    else if (write && session.kind === 'cookie' && req.origin === 'foreign') res = err(403, 'origin_rejected');\n", '']),
  m('k6', 'a read needs a CSRF token', R, ["const write = ['logout', ...NATIVE_WRITE_OPERATIONS].includes(req.operation);", "const write = ['logout', ...NATIVE_OPERATIONS].includes(req.operation);"]),
  m('k7', 'a revocation needs no CSRF token', R, ["'rotateCoverageCredential', 'revokeCoverageCredential'];", "'rotateCoverageCredential'];"]),
  m('k8', 'an unauthenticated request is answered 404 when the capability is off', R, ["    if (!user) res = err(401, 'unauthenticated');\n    else if (req.operation === 'getSession')", "    if (!user && !this.on()) res = err(404, 'not_found');\n    else if (!user) res = err(401, 'unauthenticated');\n    else if (req.operation === 'getSession')"]),
  // the invariants
  m('z1', 'the invariant lets a source hold two active credentials', R, ['if (active > 1) out.push(', 'if (false) out.push(']),
  m('z2', 'the invariant lets a retired source hold an active credential', R, ["if (s.state === 'retired' && active) out.push(", 'if (false) out.push(']),
  m('z3', 'the invariant lets a retired source keep records', R, ["if (s.state === 'retired' && s.stored !== 0) out.push(", 'if (false) out.push(']),
  m('z4', 'the invariant lets a retirement go unreported', R, ["if (s.state === 'retired' && !this.retired.includes(s.id)) out.push(", 'if (false) out.push(']),
  m('z5', 'the invariant lets a consent name another holder', R, ["if (s.consent && (s.consent.granted_by !== this.userId(s.owner) || s.consent.scope !== 'deployment_storage')) out.push(", 'if (false) out.push(']),
  m('z6', 'the invariant lets a revoked credential become active', R, ['if (first >= 0 && h.slice(first).some((x) => x !== h[first])) out.push(', 'if (false) out.push(']),
  m('z7', 'the invariant lets a store without consent pass', R, ["for (const sn of this.snapshots) if (sn.credential !== 'active' || !sn.consent || sn.retired) out.push(", 'for (const sn of this.snapshots) if (false) out.push(']),
  m('z8', 'the invariant lets a list show another account its sources', R, ['if (this.sources.find((s) => s.id === id)?.owner !== r.user) out.push(', 'if (false) out.push(']),
  // the validator
  m('u1', 'the validator ignores the replay errors', V, ['    for (const e of errors) fail(e);\n', '']),
  m('u2', 'the validator does not require each refusal', V, ["for (const code of [...Object.keys(NATIVE_REFUSALS), 'conflict',", "for (const code of ['conflict',"]),
  m('u3', 'the validator does not require the account deletion', V, ["'native-upload', 'delete-account', 'agent-token',", "'native-upload', 'agent-token',"]),
  m('u4', 'the validator does not require the write refusals', V, ["for (const mode of ['csrf:wrong', 'origin:foreign'])", 'for (const mode of [])']),
  m('u5', 'the validator does not require the switch', V, ["if (!switchesUsed.has('coverage_sources')) fail(", 'if (false) fail(']),
  m('u6', 'the validator lets a refused write go unread', V, ['if (refused >= 0 && ', 'if (false && ']),
  m('u7', 'the validator ignores the version of the case file', V, ['if (data.contract !== CONTRACT_VERSION) fail(', 'if (false) fail(']),
  m('u8', 'the validator does not require each status', V, ['for (const st of REQUIRED_STATUSES) if (!statuses.has(st)) fail(', 'for (const st of []) if (!statuses.has(st)) fail(']),
  m('u9', 'the validator does not require the observables', V, ["for (const o of ['native-uploads', 'retired-sources']) if (!observed.has(o)) fail(", "for (const o of []) if (!observed.has(o)) fail("]),
  m('u10', 'the validator does not require each upload answer', V, ['for (const code of UPLOAD_ANSWERS.filter((x) => x !== null)) if (!uploads.has(code)) fail(', 'for (const code of []) if (!uploads.has(code)) fail(']),
  m('u11', 'the validator does not require the agent token refusals', V, ['for (const op of NATIVE_WRITE_OPERATIONS) if (!modes.has(`agent-token:${op}`)) fail(', 'for (const op of []) if (!modes.has(`agent-token:${op}`)) fail(']),
  m('u12', 'the validator accepts a world without an Instance Admin', V, ["if (!Object.values(world.users).some((u) => u.role === 'instance_admin')) fail(", 'if (false) fail(']),
  m('u13', 'the validator accepts a world that holds a source', V, ['if (world.sources || world.credentials) fail(', 'if (false) fail(']),
  m('u14', 'the validator accepts a world without both observables', V, ["if (!(world.observables ?? []).includes('native-uploads') || !(world.observables ?? []).includes('retired-sources')) fail(", 'if (false) fail(']),
  m('u15', 'the validator accepts too few cases', V, ['if (total < MIN_CASES) fail(', 'if (false) fail(']),
  m('u16', 'the validator accepts a request that expects no status', V, ['if (s.request && !s.expect?.status) fail(', 'if (false) fail(']),
  m('u17', 'the validator does not require each operation', V, ["for (const op of [...NATIVE_OPERATIONS, 'getSession', 'logout']) if (!ops.has(op)) fail(", "for (const op of []) if (!ops.has(op)) fail("]),
  m('u18', 'the validator ignores a reference that models another version', V, ['!== CONTRACT_VERSION) fail(`the reference models', '!== CONTRACT_VERSION && false) fail(`the reference models']),
  m('u19', 'the validator does not require the accepted upload', V, ["if (!uploads.has(null)) fail(", 'if (false) fail(']),
  // the published document
  m('d1', 'the document version is not the one the cases name', API, ['version: 1.0.0-draft.22', 'version: 1.0.0-draft.23']),
  m('d2', 'a credential may carry any member', API, ['      required: [id, kind, created_at, expires_at, state, revoked_at]\n      additionalProperties: false\n', '      required: [id, kind, created_at, expires_at, state, revoked_at]\n']),
  m('d3', 'the issuing answer need not carry the value', API, ['          required: [id, kind, created_at, expires_at, value]\n', '          required: [id, kind, created_at, expires_at]\n']),
  m('d4', 'a replay may carry any member', API, ["      required: [source_id, credential]\n      additionalProperties: false\n      properties:\n        source_id: { $ref: '#/components/schemas/CoverageSourceId' }\n        credential: { $ref: '#/components/schemas/CoverageCredential' }", "      required: [source_id, credential]\n      properties:\n        source_id: { $ref: '#/components/schemas/CoverageSourceId' }\n        credential: { $ref: '#/components/schemas/CoverageCredential' }"]),
  m('d5', 'a rotation takes no CSRF token', API, ["        - $ref: '#/components/parameters/Csrf'\n        - $ref: '#/components/parameters/CoverageSourceId'\n        - name: Idempotency-Key", "        - $ref: '#/components/parameters/CoverageSourceId'\n        - name: Idempotency-Key"]),
  m('d6', 'a rotation needs no key', API, ["        - $ref: '#/components/parameters/CoverageSourceId'\n        - name: Idempotency-Key\n          in: header\n          required: true", "        - $ref: '#/components/parameters/CoverageSourceId'\n        - name: Idempotency-Key\n          in: header\n          required: false"]),
  m('d7', 'a consent may be for any scope', API, ["scope: { type: string, const: deployment_storage, description: 'What the holder agreed to: storage in this Deployment only.' }", "scope: { type: string, description: 'What the holder agreed to: storage in this Deployment only.' }"]),
  m('d8', 'the consent record drops a member of the coverage ingestion record', API, ['        withdrawn_with_deletion: { type: boolean }\n', '']),
  m('d9', 'the capability is required of every session', API, ['          required: [devices, messaging, send, events, observations]', '          required: [devices, messaging, send, events, observations, coverage_sources]']),
  m('d10', 'the source id has another form than coverage ingestion names', API, ["      pattern: '^src_[0-9a-f]{16}$'\n", "      pattern: '^src_[0-9a-f]{8}$'\n"]),
  m('d11', 'a source may be of any scope', API, ['        scope: { type: string, const: user }', '        scope: { type: string, enum: [user, fleet, global] }']),
  m('d12', 'a creation may name any member', API, ['      type: object\n      additionalProperties: false\n      properties:\n        label:', '      type: object\n      properties:\n        label:']),
  m('d13', 'a credential may be of another kind', API, ['        kind: { type: string, const: native }\n        created_at: { $ref: \'#/components/schemas/Timestamp\' }\n        expires_at:\n          type: [string, \'null\']\n          format: date-time\n          description: When the credential stops', '        kind: { type: string }\n        created_at: { $ref: \'#/components/schemas/Timestamp\' }\n        expires_at:\n          type: [string, \'null\']\n          format: date-time\n          description: When the credential stops']),
  m('d14', 'the Proxy does not forward the rotation', 'proxy/v1/routes.json', ['reader-api.rotateCoverageCredential', 'reader-api.rotateCoverageCredentialX']),
  m('d15', 'the source list takes a CSRF token', API, ["      operationId: listCoverageSources\n", "      operationId: listCoverageSources\n      parameters:\n        - $ref: '#/components/parameters/Csrf'\n"]),
  m('d16', 'the error codes omit source_retired', API, ['rate_limited, source_retired, consent_not_recorded]', 'rate_limited, consent_not_recorded]']),
  // the world and the cases
  m('e1', 'Dora is not an Instance Admin', WORLDS, ['"identities": [],\n          "role": "instance_admin"\n        }\n      },\n      "switches": {\n        "coverage_sources"', '"identities": []\n        }\n      },\n      "switches": {\n        "coverage_sources"']),
  m('e2', 'the capability starts off in the world', WORLDS, ['"switches": {\n        "coverage_sources": "on"', '"switches": {\n        "coverage_sources": "off"']),
  m('e3', 'the withdrawal case expects the credential still active', CASES, ['"/state": "retired", "/credentials/0/state": "revoked", "/consent/withdrawn_with_deletion": true', '"/state": "retired", "/credentials/0/state": "active", "/consent/withdrawn_with_deletion": true']),
  m('e4', 'the agent token case expects a created source', CASES, ['"Idempotency-Key": "idk_n27_b"}, "body": {}}, "expect": {"status": 403', '"Idempotency-Key": "idk_n27_b"}, "body": {}}, "expect": {"status": 201']),
  m('e5', 'the rotation case expects the new credential to be refused', CASES, ['"count": 3, "match": [{"at": "", "where": {"/credential": "${value}", "/status": 401,', '"count": 3, "match": [{"at": "", "where": {"/credential": "${value2}", "/status": 401,']),
];
// On a pull request (MUTATION_BASE set) only the mutants on changed lines run; otherwise every mutant does.
const SELECTED = selectChanged(MUTANTS, {
  fileOf: (m) => repoPath(m.file, ROOT),
  patternsOf: (m) => m.edits.map(([from]) => from),
  always: ['scripts/mutation-reader-native.mjs', 'reader-native-check.test.mjs'].map((p) => repoPath(p, ROOT)),
});
if (SELECTED.length === 0) { console.log('no mutants in the changed code; nothing to run'); process.exit(0); }

const WORKERS = Number(process.env.MUTATION_WORKERS ?? 4);

/** Runs the test file in a directory; returns the names of the tests that failed. */
const runTests = makeTestRunner('reader-native-check.test.mjs');

// Each worker owns a copy of the contracts directory, so the real files are never edited and a killed run leaves nothing behind.
const copies = Array.from({ length: WORKERS }, (_, k) => {
  const dir = mkdtempSync(join(tmpdir(), `mut-rn-${k}-`));
  cpSync(ROOT, dir, { recursive: true, filter: (s) => !s.includes('node_modules') });
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'));
  return dir;
});

// Every pattern must occur exactly once, checked before anything runs.
const bad = [];
for (const mu of MUTANTS) {
  let text = readFileSync(join(ROOT, mu.file), 'utf8');
  for (const [from, to] of mu.edits) {
    const n = text.split(from).length - 1;
    if (n !== 1) bad.push(`${mu.id}: pattern occurs ${n} times, not once: ${from.slice(0, 70)}`);
    else text = text.replace(from, () => to);
  }
}
if (bad.length) { console.error(bad.join('\n')); for (const d of copies) rmSync(d, { recursive: true, force: true }); process.exit(2); }
if (process.env.MUTATION_CHECK_ONLY) { console.log(`${MUTANTS.length} mutants, every pattern occurs once`); for (const d of copies) rmSync(d, { recursive: true, force: true }); process.exit(0); }

console.log('control: unmutated tests');
const control = await runTests(ROOT);
if (control.status !== 0 || control.named.length) {
  console.error('control failed; aborting\n', control.out.slice(-2000));
  for (const d of copies) rmSync(d, { recursive: true, force: true });
  process.exit(2);
}
console.log('control passed');

let killed = 0;
const survivors = [];
const inconclusive = [];
const lines = new Array(SELECTED.length);
const queue = SELECTED.map((mu, k) => [mu, k]);
const worker = async (dir) => {
  while (queue.length) {
    const [mu, k] = queue.shift();
    const path = join(dir, mu.file);
    const backup = readFileSync(join(ROOT, mu.file), 'utf8');
    let text = backup;
    for (const [from, to] of mu.edits) {
      const n = text.split(from).length - 1;
      if (n !== 1) throw new Error(`${mu.id}: pattern occurs ${n} times, not once: ${from.slice(0, 60)}`);
      text = text.replace(from, () => to);
    }
    if (text === backup) throw new Error(`${mu.id}: mutation changed nothing`);
    writeFileSync(path, text);
    const r = await runTests.mutant(dir);
    writeFileSync(path, backup);
    let line = `${mu.id}: ${mu.description}\n`;
    if (r.named.length) { killed++; line += `  killed by: ${r.named.join('; ')}`; }
    else if (r.status === 0) { survivors.push(mu.id); line += '  SURVIVED'; }
    else { inconclusive.push(mu.id); line += `  inconclusive (exit ${r.status} ${r.signal ?? ''}, no named failing test)`; }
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
