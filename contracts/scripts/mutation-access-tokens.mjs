#!/usr/bin/env node
/**
 * Mutation check for the access tokens contract checks: the reference model (access-tokens-reference.mjs) and the
 * validator (validate-access-tokens.mjs). The contract guards authentication, so each rule of the reference is broken
 * once (the default and the cap of each class on its own, the floor, who mints, the refusal of a presented token, the
 * live check of each class, the ways in, the revocation and its signals, the changes of the world that end tokens, the
 * audit, the rate limit, the last use, the fleet bound and the session lookup of an agent token), and so is each check
 * of the validator.
 * Run from contracts/:   node scripts/mutation-access-tokens.mjs
 *
 * It runs the unmutated tests first as a control and aborts if they fail. Each mutant then breaks one rule in the
 * source (the pattern must occur exactly once), in a private copy of this directory, and runs
 * `node --test access-tokens-check.test.mjs`. A mutant counts as killed only when the run names at least one failing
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
const R = 'access-tokens-reference.mjs';
const V = 'validate-access-tokens.mjs';
const M = (id, description, file, from, to) => ({ id, description, file, edits: [[from, to]] });

/** @type {Array<{id:string, description:string, file:string, edits:Array<[string,string]>}>} */
const MUTANTS = [
  // the bounds of each class, each on its own
  M('x1', 'the cap of an agent token is a second longer', R, 'agent: { default_s: 2592000, cap_s: 31536000 }', 'agent: { default_s: 2592000, cap_s: 31536001 }'),
  M('x2', 'the cap of a bridge token is 8 days', R, 'bridge: { default_s: 86400, cap_s: 604800 }', 'bridge: { default_s: 86400, cap_s: 691200 }'),
  M('x3', 'the cap of a connector token is a second longer', R, 'connector: { default_s: 7776000, cap_s: 31536000 }', 'connector: { default_s: 7776000, cap_s: 31536001 }'),
  M('x4', 'the default of an agent token is a minute longer', R, 'agent: { default_s: 2592000,', 'agent: { default_s: 2592060,'),
  M('x5', 'the default of a bridge token is a minute longer', R, 'bridge: { default_s: 86400,', 'bridge: { default_s: 86460,'),
  M('x6', 'the default of a connector token is a minute longer', R, 'connector: { default_s: 7776000,', 'connector: { default_s: 7776060,'),
  M('x7', 'the floor is 59 seconds', R, 'export const EXPIRY_FLOOR_S = 60;', 'export const EXPIRY_FLOOR_S = 59;'),
  M('x8', 'there is no floor', R, "  if (s < EXPIRY_FLOOR_S) return 'below the floor';\n", ''),
  M('x9', 'every class is capped by the agent cap', R, "if (s > CLASS_LIFETIMES[cls].cap_s) return 'above the cap of the class';", "if (s > CLASS_LIFETIMES.agent.cap_s) return 'above the cap of the class';"),
  M('x10', 'the cap itself is refused', R, "if (s > CLASS_LIFETIMES[cls].cap_s) return 'above the cap of the class';", "if (s >= CLASS_LIFETIMES[cls].cap_s) return 'above the cap of the class';"),
  M('x11', 'an expiry may be a fraction of a second', R, "if (!Number.isInteger(s)) return 'not an integer number of seconds';", "if (typeof s !== 'number') return 'not an integer number of seconds';"),
  M('x12', 'an expiry above the cap is clamped, not refused', R, "      if (expiryProblem(cls, body.expires_in_s)) return this.fail('invalid_expiry');\n      life = body.expires_in_s;", '      life = expiryProblem(cls, body.expires_in_s) ? CLASS_LIFETIMES[cls].cap_s : body.expires_in_s;'),
  M('x13', 'an expiry of null takes the default', R, "if ('expires_in_s' in body) {", 'if (body.expires_in_s !== undefined && body.expires_in_s !== null) {'),
  M('x14', 'a bad expiry is told invalid_value', R, "if (expiryProblem(cls, body.expires_in_s)) return this.fail('invalid_expiry');", "if (expiryProblem(cls, body.expires_in_s)) return this.fail('invalid_value');"),
  // the session and the refusal of a presented token
  M('n1', 'a token may mint', R, "  mint(actor, body = {}, { bearer } = {}) {\n    if (bearer !== undefined) return this.fail('token_cannot_mint');\n", '  mint(actor, body = {}, { bearer } = {}) {\n'),
  M('n2', 'a token may list', R, "  list(actor, { bearer } = {}) {\n    if (bearer !== undefined) return this.fail('token_cannot_mint');\n", '  list(actor, { bearer } = {}) {\n'),
  M('n3', 'a token may revoke', R, "  revoke(actor, id, { bearer } = {}) {\n    if (bearer !== undefined) return this.fail('token_cannot_mint');\n", '  revoke(actor, id, { bearer } = {}) {\n'),
  M('n4', 'a live token may mint, only an unknown one is refused', R, "  mint(actor, body = {}, { bearer } = {}) {\n    if (bearer !== undefined) return", "  mint(actor, body = {}, { bearer } = {}) {\n    if (bearer !== undefined && !this.alive(this.byHash(bearer))) return"),
  M('n5', 'the session is checked before a presented token', R, "  mint(actor, body = {}, { bearer } = {}) {\n    if (bearer !== undefined) return this.fail('token_cannot_mint');\n    if (!this.session(actor)) return this.fail('unauthenticated');", "  mint(actor, body = {}, { bearer } = {}) {\n    if (!this.session(actor)) return this.fail('unauthenticated');\n    if (bearer !== undefined) return this.fail('token_cannot_mint');"),
  M('n6', 'a presented token is refused as forbidden', R, "  list(actor, { bearer } = {}) {\n    if (bearer !== undefined) return this.fail('token_cannot_mint');", "  list(actor, { bearer } = {}) {\n    if (bearer !== undefined) return this.fail('forbidden');"),
  M('n7', 'a disabled account has a session', R, "this.users[actor] && this.users[actor].disabled !== true ? actor : null", 'this.users[actor] ? actor : null'),
  M('n8', 'a mint needs no session', R, "    if (bearer !== undefined) return this.fail('token_cannot_mint');\n    if (!this.session(actor)) return this.fail('unauthenticated');\n    const cls = body.class;", "    if (bearer !== undefined) return this.fail('token_cannot_mint');\n    if (actor === null) return this.fail('unauthenticated');\n    const cls = body.class;"),
  // who mints, and the binding
  M('a1', 'anyone mints an agent token', R, "      if (!this.isAdmin(actor)) return this.fail('forbidden');\n", ''),
  M('a2', 'a disabled Instance Admin is still one', R, 'isAdmin(u) { return this.session(u) !== null && this.users[u].admin === true; }', 'isAdmin(u) { return this.users[u]?.admin === true; }'),
  M('a3', 'an agent binding may have no area', R, "if (!Array.isArray(b.areas) || b.areas.length === 0) return 'no areas';", "if (!Array.isArray(b.areas)) return 'no areas';"),
  M('a4', 'an area may be named twice', R, "  if (new Set(b.areas).size !== b.areas.length) return 'an area twice';\n", ''),
  M('a5', 'any area is allowed', R, "  if (!b.areas.every((a) => AREAS.includes(a))) return 'an unknown area';\n", ''),
  M('a6', 'any access is allowed', R, "  if (!ACCESS.includes(b.access)) return 'an unknown access';\n", ''),
  M('a7', 'an agent binding may carry more', R, "      if (Object.keys(body.binding).length !== 2) return this.fail('invalid_value');\n", ''),
  M('a8', 'a device binding may carry more', R, "      if (Object.keys(body.binding).length !== 1) return this.fail('invalid_value');\n", ''),
  M('a9', 'a label may be empty', R, 'body.label.length < 1 || ', ''),
  M('a10', 'a label may be long', R, ' || body.label.length > LABEL_MAX)', ')'),
  M('a11', 'any class is minted', R, "    if (!CLASSES.includes(cls)) return this.fail('invalid_value');\n", ''),
  M('a12', 'a retired device takes new tokens', R, "if (!dev || dev.retired === true || !this.related(actor, dev)) return this.fail('not_found');", "if (!dev || !this.related(actor, dev)) return this.fail('not_found');"),
  M('a13', 'a caller with no relation to the device is told forbidden', R, "if (!dev || dev.retired === true || !this.related(actor, dev)) return this.fail('not_found');", "if (!dev || dev.retired === true) return this.fail('not_found');"),
  M('a14', 'anyone related mints any device class', R, "      if (!this.holdsDevice(actor, cls, dev)) return this.fail('forbidden');\n", ''),
  M('a15', 'the assigned user is no minter of a bridge token', R, "if (cls === 'bridge') return dev.assigned === u || this.owns(u, dev.fleet) || this.isAdmin(u);", "if (cls === 'bridge') return this.owns(u, dev.fleet) || this.isAdmin(u);"),
  M('a16', 'an owner is no minter of a bridge token', R, "if (cls === 'bridge') return dev.assigned === u || this.owns(u, dev.fleet) || this.isAdmin(u);", "if (cls === 'bridge') return dev.assigned === u || this.isAdmin(u);"),
  M('a17', 'an Instance Admin is no minter of a bridge token', R, "if (cls === 'bridge') return dev.assigned === u || this.owns(u, dev.fleet) || this.isAdmin(u);", "if (cls === 'bridge') return dev.assigned === u || this.owns(u, dev.fleet);"),
  M('a18', 'the assigned user mints and holds a connector token', R, "if (cls === 'connector') return this.owns(u, dev.fleet) || this.isAdmin(u);", "if (cls === 'connector') return dev.assigned === u || this.owns(u, dev.fleet) || this.isAdmin(u);"),
  M('a19', 'an Instance Admin is no minter of a connector token', R, "if (cls === 'connector') return this.owns(u, dev.fleet) || this.isAdmin(u);", "if (cls === 'connector') return this.owns(u, dev.fleet);"),
  M('a20', 'an owner is no minter of a connector token', R, "if (cls === 'connector') return this.owns(u, dev.fleet) || this.isAdmin(u);", "if (cls === 'connector') return this.isAdmin(u);"),
  M('a21', 'a disabled minter still holds the device', R, '    if (this.session(u) === null) return false;\n', ''),
  M('a22', 'everyone may know every device', R, 'related(u, dev) { return dev.assigned === u || this.owns(u, dev.fleet) || this.isAdmin(u); }', 'related(u, dev) { return true; }'),
  // the fleet bound
  M('f1', 'a fleet that does not exist may be named', R, "      if (typeof body.fleet_id !== 'string' || !this.fleets[body.fleet_id]) return this.fail('not_found');\n", ''),
  M('f2', 'a device outside the fleet named is minted for', R, "      if (dev && dev.fleet !== body.fleet_id) return this.fail('fleet_mismatch');\n", ''),
  M('f3', 'a device token keeps working when its device leaves the fleet', R, '    if (row.fleet_id !== null && dev.fleet !== row.fleet_id) return false;\n', ''),
  M('f4', 'a fleet-bound agent token sees every fleet', R, "    if (device !== undefined && row.fleet_id !== null && this.devices[device]?.fleet !== row.fleet_id) return this.fail('not_found');\n", ''),
  M('f5', 'a device outside the fleet is told forbidden', R, "this.devices[device]?.fleet !== row.fleet_id) return this.fail('not_found');", "this.devices[device]?.fleet !== row.fleet_id) return this.fail('forbidden');"),
  // the rate limit
  M('q1', 'the default limit is 100', R, 'export const RATE_DEFAULT_PER_MIN = 120;', 'export const RATE_DEFAULT_PER_MIN = 100;'),
  M('q2', 'the cap of the limit is 1000', R, 'export const RATE_CAP_PER_MIN = 600;', 'export const RATE_CAP_PER_MIN = 1000;'),
  M('q3', 'one request more than the limit is let through', R, 'if (count >= row.rate_limit_per_min)', 'if (count > row.rate_limit_per_min)'),
  M('q4', 'Retry-After is always a minute', R, "return this.fail('rate_limited', 60 - (this.now % 60));", "return this.fail('rate_limited', 60);"),
  M('q5', 'the count never resets', R, 'const count = r && r.minute === minute ? r.count : 0;', 'const count = r ? r.count : 0;'),
  M('q6', 'nothing is counted', R, '    this.rates.set(row.id, { minute, count: count + 1 });\n', ''),
  M('q7', 'a limit above the cap is accepted', R, ' || rate > RATE_CAP_PER_MIN)', ')'),
  M('q8', 'a device token may carry a limit', R, "    } else if (body.rate_limit_per_min !== undefined) return this.fail('invalid_value');\n", '    }\n'),
  M('q9', 'a limit of zero is accepted', R, 'if (!Number.isInteger(rate) || rate < 1 ||', 'if (!Number.isInteger(rate) ||'),
  M('q10', 'rate_limited is not retryable', R, "retryable: code === 'rate_limited' }", 'retryable: false }'),
  M('q11', 'the limit is shared by every token', R, 'const r = this.rates.get(row.id);', "const r = this.rates.get('all');"),
  // the last use
  M('l1', 'the last use moves only after more than a minute', R, 'this.now - row.last_used_at >= LAST_USED_GRANULARITY_S', 'this.now - row.last_used_at > LAST_USED_GRANULARITY_S'),
  M('l2', 'the last use moves at every use', R, 'if (row.last_used_at === null || this.now - row.last_used_at >= LAST_USED_GRANULARITY_S) row.last_used_at = this.now;', 'row.last_used_at = this.now;'),
  M('l3', 'an API request is not a use', R, "    this.touch(row);\n    if (write)", '    if (write)'),
  M('l4', 'a lookup is not a use', R, "    this.touch(row);\n    const m = row.minted_by;", '    const m = row.minted_by;'),
  M('l5', 'a refused request is a use', R, "    this.rates.set(row.id, { minute, count: count + 1 });\n", "    this.rates.set(row.id, { minute, count: count + 1 });\n    this.touch(row);\n"),
  // the live check
  M('v1', 'a revoked token works', R, '    if (row.revoked_at !== null) return false;\n', ''),
  M('v2', 'a token works at its expiry', R, 'if (this.now >= row.expires_at) return false;', 'if (this.now > row.expires_at) return false;'),
  M('v3', 'a token never expires', R, '    if (this.now >= row.expires_at) return false;\n', ''),
  M('v4', 'the binding is never checked again', R, '    return this.bindingHolds(row);\n  }', '    return true;\n  }'),
  M('v5', 'an agent token\'s minter need not stay an Instance Admin', R, "if (row.class === 'agent') return this.isAdmin(m);", "if (row.class === 'agent') return this.session(m) !== null;"),
  M('v6', 'a retired device\'s token works', R, '    if (!dev || dev.retired === true) return false;\n', '    if (!dev) return false;\n'),
  M('v7', 'the first answer is cached', R, '  alive(row) {\n    if (!row) return false;\n', '  alive(row) {\n    if (!row) return false;\n    if (this.cache?.has(row.id)) return this.cache.get(row.id);\n    (this.cache ??= new Map()).set(row.id, row.revoked_at === null && this.now < row.expires_at && this.bindingHolds(row));\n'),
  // the ways in
  M('o1', 'a device token opens the API', R, "if (!row || row.class !== 'agent' || !this.alive(row)) return this.fail('unauthenticated');", "if (!row || !this.alive(row)) return this.fail('unauthenticated');"),
  M('o2', 'a device token opens any device\'s hold', R, " || row.binding.device_id !== device) return { status: HOLD_REFUSED };", ') return { status: HOLD_REFUSED };'),
  M('o3', 'a bridge token fetches DFU packages', R, "if (!row || row.class !== 'connector' || !this.alive(row) || !job", "if (!row || row.class === 'agent' || !this.alive(row) || !job"),
  M('o4', 'a closed job\'s package is served', R, ' || job.open !== true', ''),
  M('o5', 'another device\'s package is served', R, ' || job.device !== row.binding.device_id) return { status: DFU_REFUSED };', ') return { status: DFU_REFUSED };'),
  M('o6', 'an agent token opens every area', R, "    if (!row.binding.areas.includes(area)) return this.fail('forbidden');\n", ''),
  M('o7', 'a read token writes', R, "    if (write && row.binding.access !== 'write') return this.fail('forbidden');\n", ''),
  M('o8', 'a hold socket is refused with 401', R, 'export const HOLD_REFUSED = 403;', 'export const HOLD_REFUSED = 401;'),
  M('o9', 'a DFU fetch is refused with 403', R, 'export const DFU_REFUSED = 404;', 'export const DFU_REFUSED = 403;'),
  M('o10', 'an unusable agent token is told forbidden', R, "if (!row || row.class !== 'agent' || !this.alive(row)) return this.fail('unauthenticated');", "if (!row || row.class !== 'agent') return this.fail('unauthenticated');\n    if (!this.alive(row)) return this.fail('forbidden');"),
  // the session lookup of an agent token
  M('k1', 'a token sent as a cookie is looked up', R, "    if (kind !== 'agent_token') return denied('unknown');\n", ''),
  M('k2', 'a read token passes a write lookup', R, "    if (purpose === 'write' && row.binding.access !== 'write') return denied('out_of_scope');\n", ''),
  M('k3', 'a read token\'s write lookup is unknown', R, "return denied('out_of_scope');", "return denied('unknown');"),
  M('k4', 'an area outside the token is unavailable', R, "row.binding.areas.includes(a) ? 'available' : 'forbidden'", "row.binding.areas.includes(a) ? 'available' : 'unavailable'"),
  M('k5', 'the session_ref is not the token id', R, 'user_id: m, session_ref: row.id,', "user_id: m, session_ref: `ref-${row.id}`,"),
  M('k6', 'the Caller does not say agent_token', R, "expires_at: isoOf(row.expires_at), credential: 'agent_token',", 'expires_at: isoOf(row.expires_at),'),
  M('k7', 'an unusable token is looked up', R, "if (!row || row.class !== 'agent' || !this.alive(row)) return denied('unknown');", "if (!row || row.class !== 'agent') return denied('unknown');"),
  M('k8', 'a device token is looked up', R, "if (!row || row.class !== 'agent' || !this.alive(row)) return denied('unknown');", "if (!row || !this.alive(row)) return denied('unknown');"),
  M('k9', 'a lookup of an agent token returns a CSRF token', R, "expires_at: isoOf(row.expires_at), credential: 'agent_token',", "expires_at: isoOf(row.expires_at), credential: 'agent_token', ...(purpose === 'session' ? { csrf_token: 'synthetic-csrf-token-x' } : {}),"),
  // revocation and its signals
  M('r1', 'a revoked token is revoked again', R, "    if (row.revoked_at === null) this.end(row, 'revoked', actor);", "    this.end(row, 'revoked', actor);"),
  M('r2', 'an Instance Admin sees and revokes every token', R, 'visible(actor, row) { return row.minted_by === actor; }', 'visible(actor, row) { return row.minted_by === actor || this.isAdmin(actor); }'),
  M('r3', 'an owner sees and revokes the device tokens of the fleet\'s devices', R, 'visible(actor, row) { return row.minted_by === actor; }', 'visible(actor, row) { return row.minted_by === actor || (row.class !== \'agent\' && this.owns(actor, this.devices[row.binding.device_id]?.fleet)); }'),
  M('r13', 'an owner sees and revokes the assignee\'s tokens of their devices only', R, 'visible(actor, row) { return row.minted_by === actor; }', 'visible(actor, row) { return row.minted_by === actor || (row.class === \'bridge\' && this.owns(actor, this.devices[row.binding.device_id]?.fleet)); }'),
  M('r14', 'nobody sees a token, not even its minter', R, 'visible(actor, row) { return row.minted_by === actor; }', 'visible(actor, row) { void actor; void row; return false; }'),
  M('r15', 'a co-owner of the same fleet sees the other owner\'s tokens', R, 'visible(actor, row) { return row.minted_by === actor; }', 'visible(actor, row) { return row.minted_by === actor || (row.class !== \'agent\' && this.owns(actor, this.devices[row.binding.device_id]?.fleet) && this.owns(row.minted_by, this.devices[row.binding.device_id]?.fleet)); }'),
  // the end of an assignment
  M('g1', 'an assignment ended ends nothing', R, "    if (former !== null && former !== user) this.endAll((row) => row.class !== 'agent' && row.minted_by === former && row.binding.device_id === deviceId, 'minter_lost_role', actor);\n", ''),
  M('g2', 'an assignment ended ends every device token of the device', R, "if (former !== null && former !== user) this.endAll((row) => row.class !== 'agent' && row.minted_by === former && row.binding.device_id === deviceId, 'minter_lost_role', actor);", "if (former !== null && former !== user) this.endAll((row) => row.class !== 'agent' && row.binding.device_id === deviceId, 'minter_lost_role', actor);"),
  M('g3', 'an assignment ended ends the former assignee\'s tokens for every device', R, "if (former !== null && former !== user) this.endAll((row) => row.class !== 'agent' && row.minted_by === former && row.binding.device_id === deviceId, 'minter_lost_role', actor);", "if (former !== null && former !== user) this.endAll((row) => row.class !== 'agent' && row.minted_by === former, 'minter_lost_role', actor);"),
  M('g4', 'an assignment ended is told as a plain revoke', R, "row.binding.device_id === deviceId, 'minter_lost_role', actor);", "row.binding.device_id === deviceId, 'revoked', actor);"),
  M('g5', 'the same assignee again ends their tokens', R, 'if (former !== null && former !== user) this.endAll(', 'if (former !== null) this.endAll('),
  M('g6', 'the assignment does not change', R, '    this.devices[deviceId].assigned = user;\n', ''),
  M('g7', 'an assignment ended ends the former assignee\'s agent tokens too', R, "this.endAll((row) => row.class !== 'agent' && row.minted_by === former && row.binding.device_id === deviceId,", "this.endAll((row) => row.minted_by === former && (row.class === 'agent' || row.binding.device_id === deviceId),"),
  M('g8', 'the former assignee is the new one', R, 'const former = this.devices[deviceId].assigned ?? null;', 'const former = user;'),
  M('r4', 'anyone revokes any token', R, "if (!row || !this.visible(actor, row)) return this.fail('not_found');", "if (!row) return this.fail('not_found');"),
  M('r5', 'an invisible token is told forbidden', R, "if (!row || !this.visible(actor, row)) return this.fail('not_found');", "if (!row) return this.fail('not_found');\n    if (!this.visible(actor, row)) return this.fail('forbidden');"),
  M('r6', 'a revoked agent token is not on the feed', R, "    if (row.class === 'agent') this.feed.push({ type: 'revocation', session_ref: row.id, reason: 'revoked' });\n", ''),
  M('r7', 'the feed carries the cascade\'s reason', R, "session_ref: row.id, reason: 'revoked' });", 'session_ref: row.id, reason });'),
  M('r8', 'an open hold socket gets no frame', R, "    for (const h of this.holds.filter((x) => x.token_id === row.id)) this.frames.push({ token_id: row.id, device_id: h.device_id, frame: { ...REVOKED_FRAME }, close: REVOKED_CLOSE });\n", ''),
  M('r9', 'an open hold socket stays open', R, '    this.holds = this.holds.filter((x) => x.token_id !== row.id);\n', ''),
  M('r10', 'the socket closes with 1000', R, 'export const REVOKED_CLOSE = 1008;', 'export const REVOKED_CLOSE = 1000;'),
  M('r11', 'the frame says another reason', R, "export const REVOKED_FRAME = { type: 'refused', reason: 'connector token revoked' };", "export const REVOKED_FRAME = { type: 'refused', reason: 'token revoked' };"),
  M('r12', 'a revoke records no time', R, '    row.revoked_at = this.now;\n    row.revoked_reason = reason;', '    row.revoked_at = 0;\n    row.revoked_reason = reason;'),
  // the changes of the world that end tokens
  M('c1', 'an enrolment revoked ends nothing', R, "  revokeEnrolment(deviceId, actor) { this.endAll((row) => row.class !== 'agent' && row.binding.device_id === deviceId, 'enrolment_revoked', actor); }", '  revokeEnrolment(deviceId, actor) { void deviceId; void actor; }'),
  M('c2', 'a retired device ends nothing', R, "    this.endAll((row) => row.class !== 'agent' && row.binding.device_id === deviceId, 'device_retired', actor);\n", ''),
  M('c3', 'a disabled account ends nothing', R, "    this.endAll((row) => row.minted_by === user, 'account_disabled', actor);\n", ''),
  M('c4', 'an ended token is ended again', R, 'if (row.revoked_at === null && pick(row)) this.end(row, reason, actor);', 'if (pick(row)) this.end(row, reason, actor);'),
  M('c5', 'an owner removed ends the co-owners\' tokens too', R, "this.endAll((row) => row.class !== 'agent' && row.minted_by === user && this.deviceOf(row)?.fleet === fleet, 'minter_lost_role', actor);", "this.endAll((row) => row.class !== 'agent' && this.deviceOf(row)?.fleet === fleet, 'minter_lost_role', actor);"),
  M('c6', 'an owner removed loses their tokens for every fleet', R, "this.endAll((row) => row.class !== 'agent' && row.minted_by === user && this.deviceOf(row)?.fleet === fleet, 'minter_lost_role', actor);", "this.endAll((row) => row.class !== 'agent' && row.minted_by === user, 'minter_lost_role', actor);"),
  M('c7', 'an owner removed keeps their tokens', R, "    this.endAll((row) => row.class !== 'agent' && row.minted_by === user && this.deviceOf(row)?.fleet === fleet, 'minter_lost_role', actor);\n", ''),
  M('c8', 'an owner removed is a plain revoke', R, "this.deviceOf(row)?.fleet === fleet, 'minter_lost_role', actor);", "this.deviceOf(row)?.fleet === fleet, 'revoked', actor);"),
  M('c9', 'a transfer ends nothing', R, "    this.endAll((row) => row.class !== 'agent' && this.deviceOf(row)?.fleet === fleet, 'fleet_transferred', actor);\n", ''),
  M('c10', 'a transfer ends only the tokens the old owner minted', R, "this.endAll((row) => row.class !== 'agent' && this.deviceOf(row)?.fleet === fleet, 'fleet_transferred', actor);", "this.endAll((row) => row.class !== 'agent' && row.minted_by === from && this.deviceOf(row)?.fleet === fleet, 'fleet_transferred', actor);"),
  M('c11', 'a transfer keeps an Instance Admin\'s tokens', R, "this.endAll((row) => row.class !== 'agent' && this.deviceOf(row)?.fleet === fleet, 'fleet_transferred', actor);", "this.endAll((row) => row.class !== 'agent' && !this.isAdmin(row.minted_by) && this.deviceOf(row)?.fleet === fleet, 'fleet_transferred', actor);"),
  M('c12', 'a transfer is told as a lost role', R, "this.deviceOf(row)?.fleet === fleet, 'fleet_transferred', actor);", "this.deviceOf(row)?.fleet === fleet, 'minter_lost_role', actor);"),
  M('c13', 'a transfer changes no owner', R, '    this.fleets[fleet].owners = this.fleets[fleet].owners.map((u) => (u === from ? to : u));\n', ''),
  M('c14', 'a transfer ends every fleet\'s tokens', R, "this.endAll((row) => row.class !== 'agent' && this.deviceOf(row)?.fleet === fleet, 'fleet_transferred', actor);", "this.endAll((row) => row.class !== 'agent', 'fleet_transferred', actor);"),
  M('c15', 'a transfer ends agent tokens too', R, "this.endAll((row) => row.class !== 'agent' && this.deviceOf(row)?.fleet === fleet, 'fleet_transferred', actor);", "this.endAll((row) => row.class === 'agent' || this.deviceOf(row)?.fleet === fleet, 'fleet_transferred', actor);"),
  // a device token its minter lost access to lists with device_id null; any other keeps its binding
  M('y1', 'no redaction on minter_lost_role', R, "  'minter_lost_role',\n  'fleet_transferred',\n];", "  'fleet_transferred',\n];"),
  M('y2', 'no redaction on fleet_transferred', R, "  'minter_lost_role',\n  'fleet_transferred',\n];", "  'minter_lost_role',\n];"),
  M('y3', 'redaction on a plain revoke', R, "  'minter_lost_role',\n  'fleet_transferred',\n];", "  'minter_lost_role',\n  'fleet_transferred',\n  'revoked',\n];"),
  M('y4', 'redaction on every revoked device token', R, "if (row.class !== 'agent' && REDACTED_REASONS.includes(row.revoked_reason)) v.binding = { device_id: null };", "if (row.class !== 'agent' && row.revoked_reason !== null) v.binding = { device_id: null };"),
  M('y5', 'a redacted token loses its whole binding', R, 'v.binding = { device_id: null };', 'v.binding = null;'),
  M('y6', 'the redaction is written to the stored row, and the audit loses the id', R, 'if (row.class !== \'agent\' && REDACTED_REASONS.includes(row.revoked_reason)) v.binding = { device_id: null };', 'if (row.class !== \'agent\' && REDACTED_REASONS.includes(row.revoked_reason)) { row.binding = { device_id: null }; v.binding = { device_id: null }; }'),
  M('y7', 'the reference keeps the id on every record', R, "    if (row.class !== 'agent' && REDACTED_REASONS.includes(row.revoked_reason)) v.binding = { device_id: null };\n", ''),
  M('S1', 'token.schema.json lets any record hide its device id', 'access-tokens/v1/schemas/token.schema.json', ',\n    {"if": {"required": ["binding"], "properties": {"binding": {"required": ["device_id"], "properties": {"device_id": {"type": "null"}}}}}, "then": {"properties": {"revoked_reason": {"enum": ["minter_lost_role", "fleet_transferred"]}}}}\n', '\n'),
  M('S2', 'the document lets any record hide its device id', 'access-tokens/v1/openapi.yaml', "      then: { properties: { revoked_reason: { enum: [minter_lost_role, fleet_transferred] } } }\n", "      then: { properties: { revoked_reason: { enum: [minter_lost_role, fleet_transferred, revoked, enrolment_revoked, device_retired, account_disabled, null] } } }\n"),
  M('S3', 'token.schema.json lets a hidden id stand on a plain revoke', 'access-tokens/v1/schemas/token.schema.json', '"then": {"properties": {"revoked_reason": {"enum": ["minter_lost_role", "fleet_transferred"]}}}}', '"then": {"properties": {"revoked_reason": {"enum": ["minter_lost_role", "fleet_transferred", "revoked"]}}}}'),
  M('S4', 'a mint may name no device', 'access-tokens/v1/openapi.yaml', "    DeviceBinding:\n      type: object\n      required: [device_id]\n      additionalProperties: false\n      properties:\n        device_id: { $ref: '#/components/schemas/Id' }\n", "    DeviceBinding:\n      type: object\n      required: [device_id]\n      additionalProperties: false\n      properties:\n        device_id: { oneOf: [{ $ref: '#/components/schemas/Id' }, { type: 'null' }] }\n"),
  M('V72', 'a record that keeps its device id after its minter lost access passes', V, "            if (hidden && rec.binding.device_id !== null) errors.push(", "            if (false) errors.push("),
  M('V73', 'a record that hides its device id for another reason passes', V, "            if (!hidden && rec.binding.device_id === null) errors.push(", "            if (false) errors.push("),
  M('V74', 'no case need list a hidden device id', V, "  for (const r of REDACTED_REASONS) if (!seen.redacted.has(r)) fail(", "  for (const r of REDACTED_REASONS) if (false) fail("),
  // the audit
  M('u1', 'a mint is not audited', R, "    this.writeAudit(actor, 'token_minted', row);\n", ''),
  M('u2', 'a revoke carries no reason', R, "this.writeAudit(actor, 'token_revoked', row, { reason });", "this.writeAudit(actor, 'token_revoked', row);"),
  M('u3', 'a write with a token is not audited', R, "if (write) this.audit.push({", 'if (false) this.audit.push({'),
  M('u4', 'a write with a token is audited without the account', R, "actor_id: row.minted_by, action: 'token_write'", "actor_id: 'system', action: 'token_write'"),
  M('u5', 'a revoke that follows a change names nobody', R, "    if (row.revoked_at === null) this.end(row, 'revoked', actor);", "    if (row.revoked_at === null) this.end(row, 'revoked', 'system');"),
  M('u6', 'an audit entry has no binding', R, 'token_id: row.id, binding: clone(row.binding), fleet_id: row.fleet_id, expires_at: row.expires_at, ...extra });', 'token_id: row.id, fleet_id: row.fleet_id, expires_at: row.expires_at, ...extra });'),
  M('u7', 'a refused write is audited', R, "    if (write && row.binding.access !== 'write') return this.fail('forbidden');\n", "    if (write && row.binding.access !== 'write') { this.audit.push({ id: `aud-${++this.counters.aud}`, at: this.now, actor_id: row.minted_by, action: 'token_write', class: row.class, token_id: row.id, binding: clone(row.binding), fleet_id: row.fleet_id, expires_at: row.expires_at, area }); return this.fail('forbidden'); }\n"),
  // the secret
  M('z1', 'the secret is 128 bits', R, "n.toString(16).padStart(64, '0')", "n.toString(16).padStart(32, '0')"),
  M('z2', 'the secret itself is stored', R, '      hash: sha256(secret),', '      hash: secret,'),
  M('z3', 'a record carries the hash', R, '    const { hash, ...rec } = row;\n    void hash;\n    const v = clone(rec);', '    const v = clone(row);'),
  M('z4', 'a token is found by its raw secret', R, '    const h = sha256(secret);', '    const h = secret;'),
  M('z5', 'a token is found by a prefix of its secret', R, '    for (const row of this.tokens.values()) if (row.hash === h) return row;', '    for (const row of this.tokens.values()) if (row.hash === h || (secret.length >= 8 && row.hash === sha256(this.issued.find((s) => s.startsWith(secret)) ?? ""))) return row;'),
  // the invariants
  M('i1', 'the invariants do not look for a secret', R, "    for (const s of this.issued) if (visible.includes(s)) bad.push('a secret is in the audit, the feed, a frame or a stored record');\n", ''),
  M('i2', 'the invariants do not look for a stored secret', R, "      if ('secret' in row) bad.push(`${row.id}: the secret is stored`);\n", ''),
  M('i3', 'the invariants do not look for a hash', R, "      if (visible.includes(row.hash)) bad.push(`${row.id}: the hash of the secret is in the audit, the feed, a frame or a record`);\n", ''),
  M('i4', 'the invariants do not check a lifetime', R, "      if (life < EXPIRY_FLOOR_S || life > CLASS_LIFETIMES[row.class].cap_s) bad.push(`${row.id}: a lifetime of ${life} s is outside the class's bounds`);\n", ''),
  M('i5', 'the invariants do not count mint entries', R, "    if (minted !== this.tokens.size) bad.push(`${minted} mint entries for ${this.tokens.size} tokens`);\n", ''),
  M('i6', 'the invariants do not count revoke entries', R, "    if (revoked !== [...this.tokens.values()].filter((r) => r.revoked_at !== null).length) bad.push('a revoked token without its one audit entry');\n", ''),
  M('i7', 'the invariants accept any audit action', R, "    for (const e of this.audit) if (!AUDIT_ACTIONS.includes(e.action)) bad.push(`audit action ${e.action} is not in the contract`);\n", ''),
  M('i8', 'the invariants accept a socket open on a revoked token', R, "    for (const h of this.holds) if (this.tokens.get(h.token_id).revoked_at !== null) bad.push(`a hold socket stays open on revoked ${h.token_id}`);\n", ''),
  // the validator
  M('V1', 'the scan accepts a private name', V, '  if (PRIVATE_NAMES.test(text)) fail(`${name}: contains a private name`);\n', ''),
  M('V2', 'the scan accepts an issue number', V, '  if (/#\\d+/.test(text)) fail(`${name}: contains an issue-style number reference`);\n', ''),
  M('V3', 'the scan accepts a secret that looks random', V, "  for (const m of text.matchAll(/mtk_[0-9a-f]{64}/g)) if (!SYNTHETIC_SECRET.test(m[0])) fail(", "  for (const m of text.matchAll(/mtk_[0-9a-f]{64}/g)) if (false && !SYNTHETIC_SECRET.test(m[0])) fail("),
  M('V4', 'the scan accepts a host name', V, "    if (/\\.(com|cloud|dk|net|org|io|lan|local|app|dev|eu|me|info|biz|co)$/.test(h) && !HOST_OK.test(h)) fail(", "    if (false && !HOST_OK.test(h)) fail("),
  M('V5', 'the scan accepts a literal token', V, '  if (/Bearer (?!<token>)[A-Za-z0-9._~-]{8,}/.test(text)) fail(`${name}: contains a literal token`);\n', ''),
  M('V6', 'a rule nobody exercises passes', V, '  for (const r of ruleIds) if (!cited.has(r)) fail(`no case exercises the rule ${r}`);\n', ''),
  M('V7', 'a rule that does not exist may be cited', V, "      for (const r of c.rules) { if (!ruleIds.has(r)) fail(`${c.id} cites a rule that does not exist: ${r}`); cited.add(r); }", '      for (const r of c.rules) cited.add(r);'),
  M('V8', 'an error code no case asserts passes', V, '  for (const code of Object.keys(ERRORS)) if (!seen.codes.has(code)) fail(`no case asserts the error code ${code}`);\n', ''),
  M('V9', 'a reason no case reaches passes', V, '  for (const r of REVOKE_REASONS) if (!seen.reasons.has(r)) fail(`no case revokes a token with the reason ${r}`);\n', ''),
  M('V10', 'two refusals at the facade pass', V, '  if (new Set(unauth.map((x) => JSON.stringify(x))).size > 1) fail(', '  if (false) fail('),
  M('V11', 'two refusals at the hold socket pass', V, '  if (refusals.hold.size > 1) fail(', '  if (false) fail('),
  M('V12', 'a request with no expectation passes', V, "      if (!e) { errors.push(`${where}: a request with no expectation`); return; }", '      if (!e) return;'),
  M('V13', 'a use with no expectation passes', V, "        if (!e) { errors.push(`${where}: a use with no expectation`); break; }", '        if (!e) break;'),
  M('V14', 'a lookup with no expectation passes', V, "        if (!e) { errors.push(`${where}: a lookup with no expectation`); break; }", '        if (!e) break;'),
  M('V15', 'a case may end on an action', V, "  if (!last.expect) errors.push(`${c.id}: the case does not end on an assertion`);\n", ''),
  M('V16', 'a peek may assert nothing', V, "        if (!e) { errors.push(`${where}: a peek that asserts nothing`); break; }", '        if (!e) break;'),
  M('V17', 'schema_invalid is not compared with the schema', V, "        if (st.schema_invalid && valid) errors.push(`${where}: marked schema_invalid, and the schema accepts it`);\n        else if", '        if'),
  M('V18', 'a body the schema refuses passes unmarked', V, "        else if (!st.schema_invalid && !valid) errors.push(`${where}: request body does not match MintRequest: ${JSON.stringify(check.MintRequest.errors)}`);\n", ''),
  M('V19', 'the document may bound an expiry otherwise', V, "    if (v.properties.expires_in_s.minimum !== EXPIRY_FLOOR_S || v.properties.expires_in_s.maximum !== life.cap_s) fail(", '    if (false) fail('),
  M('V20', 'the document may name other error codes', V, "  if (!same(S.Error.properties.code.enum, Object.keys(ERRORS))) fail('openapi.yaml Error codes differ from the reference');\n", ''),
  M('V21', 'the document may name other areas', V, "  if (!same(S.Area.enum, AREAS)) fail('openapi.yaml areas differ from the reference');\n", ''),
  M('V22', 'the document may carry the secret in a record', V, "  for (const name of ['Token', 'AuditEntry', 'TokenList']) if (/secret|hash/.test(JSON.stringify(S[name].properties))) fail(", "  for (const name of ['TokenList']) if (/secret|hash/.test(JSON.stringify(S[name].properties))) fail("),
  M('V23', 'the document may shorten the secret', V, "  if (S.Secret.pattern !== SECRET_PATTERN) fail('openapi.yaml secret pattern differs from the reference');\n", ''),
  M('V24', 'the session lookup may be another major', V, '    if (majorOf(lookupDoc.info.version) !== SESSION_LOOKUP_MAJOR) fail(', '    if (false) fail('),
  M('V25', 'the session lookup may lack out_of_scope', V, "    if (!L.Denied.properties.reason.enum.includes('out_of_scope')) fail('session-lookup Denied has no out_of_scope');\n", ''),
  M('V26', 'the session lookup may lack credential_kind', V, "    if (!same(L.LookupRequest.properties.credential_kind?.enum, ['cookie', 'agent_token']) || L.LookupRequest.properties.credential_kind?.default !== 'cookie') fail(", '    if (false) fail('),
  M('V27', 'the session lookup may lack the facade row', V, "    if (!/\\|\\s*`out_of_scope`\\s*\\|/.test(lookupDoc.info.description)) fail('session-lookup has no row for out_of_scope in its facade table');\n", ''),
  M('V28', 'a missing session lookup passes', V, "  if (!lookupDoc) fail('session-lookup/v1/openapi.yaml is not beside this contract');\n  else {", '  if (lookupDoc) {'),
  M('V29', 'the session lookup may lack the Caller credential', V, "    if (!same(L.Caller.properties.credential?.enum, ['session', 'agent_token']) || L.Caller.required.includes('credential')) fail(", '    if (false) fail('),
  M('V30', 'a profile class may drift', V, "  if (!same(profile.classes.map((x) => [x.class, x.default_s, x.cap_s]), CLASSES.map((cls) => [cls, CLASS_LIFETIMES[cls].default_s, CLASS_LIFETIMES[cls].cap_s]))) fail('profile.json classes differ from the reference');\n", ''),
  M('V31', 'a profile parameter may drift', V, "  if (!same(profile.parameters, { expiry_floor_s: EXPIRY_FLOOR_S,", "  if (false && !same(profile.parameters, { expiry_floor_s: EXPIRY_FLOOR_S,"),
  M('V32', 'a rule id may repeat', V, '  for (const r of profile.rules) { if (ruleIds.has(r.id)) fail(`rule id repeats: ${r.id}`); ruleIds.add(r.id); }', '  for (const r of profile.rules) ruleIds.add(r.id);'),
  M('V33', 'a decision may cite nothing', V, '  for (const dc of profile.decisions) for (const r of dc.rules) if (!ruleIds.has(r)) fail(`decision ${dc.id} cites a rule that does not exist: ${r}`);\n', ''),
  M('V34', 'the README may leave out a rule', V, '  for (const r of profile.rules) if (!readme.includes(`\\`${r.id}\\``)) fail(`README.md does not state the rule ${r.id}`);\n', ''),
  M('V35', 'the README may leave out a decision', V, '  for (const dc of profile.decisions) if (!readme.includes(`\\`${dc.id}\\``)) fail(`README.md does not state the decision ${dc.id}`);\n', ''),
  M('V36', 'the README may leave out a file', V, '  for (const f of allFiles) if (!readme.includes(`\\`${f}\\``)) fail(`README.md does not reference ${f}`);\n', ''),
  M('V37', 'the README may lack the open choices', V, "  if (!/## Open choices for the owner\\n\\n(None|[^|\\n]*\\n\\n\\|)/.test(readme)) fail('README.md has no \"Open choices for the owner\" section');\n", ''),
  M('V38', 'an example the schema accepts passes', V, '    if (v(bad)) fail(`the schema must refuse ${name}`);\n', ''),
  M('V39', 'a fixture may drift from its case', V, '    if (JSON.stringify(body) !== JSON.stringify(fixtures[name])) fail(`fixtures/${f} is not the body the case produces`);\n', ''),
  M('V40', 'a secret in an answer passes', V, "        for (const s of d.issued) if (text.includes(s)) errors.push(`${where}: a secret is in the answer`);\n", ''),
  M('V41', 'a hash in an answer passes', V, "        for (const row of d.tokens.values()) if (text.includes(row.hash)) errors.push(`${where}: the hash of a secret is in the answer`);\n", ''),
  M('V42', 'the stored hash is not compared with the secret', V, "        if (op === 'mintToken' && r.body.token.id && d.tokens.get(r.body.token.id)?.hash !== sha256(r.body.secret)) errors.push(", "        if (false) errors.push("),
  M('V43', 'a lookup request need not fit the session lookup', V, "        if (check.LookupRequest && !check.LookupRequest(body)) errors.push(", '        if (false) errors.push('),
  M('V44', 'a lookup answer need not fit the session lookup', V, '        if (schema && !schema(r.body)) errors.push(', '        if (false) errors.push('),
  M('V45', 'a feed item need not fit the session lookup', V, "  if (check.RevocationItem) for (const item of d.feed) if (!check.RevocationItem(item)) errors.push(", "  if (false) for (const item of d.feed) if (!check.RevocationItem(item)) errors.push("),
  M('V46', 'an audit entry need not fit the standalone schema', V, "    if (!check.AuditStandalone(a)) errors.push(", '    if (false) errors.push('),
  M('V47', 'an audit entry need not fit the document', V, "    if (!check.AuditEntry(a)) errors.push(", '    if (false) errors.push('),
  M('V48', 'a record need not fit the standalone schema', V, "          if (!check.TokenStandalone(rec)) errors.push(", '          if (false) errors.push('),
  M('V49', 'an answer need not fit the document', V, '        if (!schema(r.body)) errors.push(`${where}: answer does not match ${OK_SCHEMA[op]}', '        if (false) errors.push(`${where}: answer does not match ${OK_SCHEMA[op]}'),
  M('V50', 'an error body need not fit the document', V, "        if (!check.Error(r.error)) errors.push(`${where}: error body: ${JSON.stringify(check.Error.errors)}`);\n        if (e.code !== r.error.code) errors.push(`${where}: error ${r.error.code}, expected ${e.code}`);\n        else seen.codes.add(e.code);\n      } else {\n        if (e.code) errors.push(`${where}: expected error ${e.code}, got ${r.status}`);\n        const schema", "        if (e.code !== r.error.code) errors.push(`${where}: error ${r.error.code}, expected ${e.code}`);\n        else seen.codes.add(e.code);\n      } else {\n        if (e.code) errors.push(`${where}: expected error ${e.code}, got ${r.status}`);\n        const schema"),
  M('V51', 'a use\'s error body need not fit the document', V, "          if (!check.Error(r.error)) errors.push(`${where}: error body: ${JSON.stringify(check.Error.errors)}`);\n          if (e.code !== r.error.code)", '          if (e.code !== r.error.code)'),
  M('V52', 'a use status is not compared', V, "        if (r.status !== e.status) errors.push(`${where}: status ${r.status}, expected ${e.status}`);\n        seen.uses", '        seen.uses'),
  M('V53', 'a lookup status is not compared', V, "        if (r.status !== e.status) errors.push(`${where}: status ${r.status}, expected ${e.status}`);\n        const schema = r.status === 200", '        const schema = r.status === 200'),
  M('V54', 'a lookup body is not compared', V, "        if (e.body && !subset(e.body, r.body)) errors.push(`${where}: expected ${JSON.stringify(e.body)}, got ${JSON.stringify(r.body)}`);\n        seen.lookups", '        seen.lookups'),
  M('V55', 'Retry-After is not compared', V, "          if (e.retry_after_s !== r.retry_after_s) errors.push(", '          if (false) errors.push('),
  M('V69', 'an assignment is set without its cascade', V, "        else if (st.op === 'assign') d.assignDevice(st.device, st.user, actor);", "        else if (st.op === 'assign') d.devices[st.device].assigned = st.user;"),
  M('V70', 'an assignment ended is not replayed', V, "        else if (st.op === 'end_assignment') d.assignDevice(st.device, null, actor);\n", ''),
  M('V71', 'no case need end an assignment', V, "'remove_owner', 'end_assignment', 'assign', 'transfer']", "'remove_owner', 'assign', 'transfer']"),
  M('V56', 'an unknown world action passes', V, "        else errors.push(`${where}: unknown world action ${st.op}`);\n", ''),
  M('V57', 'a peek count is not compared', V, "        if (e.count !== undefined && list.length !== e.count) errors.push(", '        if (false) errors.push('),
  M('V58', 'a case file of another contract passes', V, '    if (cf.contract !== contract) fail(`cases/${f} names ${cf.contract}, the document is ${contract}`);\n', ''),
  M('V59', 'a world of another contract passes', V, '  if (worldFile.contract !== contract) fail(`cases/world.json names ${worldFile.contract}, the document is ${contract}`);\n', ''),
  M('V60', 'a repeated case id passes', V, '      if (ids.has(c.id)) fail(`${c.id}: id repeats`);\n', ''),
  M('V61', 'the document may be another version', V, "  if (doc.info.version !== CONTRACT_VERSION) fail(`openapi.yaml version ${doc.info.version} is not the reference's ${CONTRACT_VERSION}`);\n", ''),
  M('V62', 'a lookup may return a CSRF token', V, "        if (r.status === 200 && 'csrf_token' in r.body) errors.push(`${where}: a CSRF token for an agent token`);\n", ''),
  M('V63', 'a status the document does not declare passes', V, '      if (!ctx.ops[op].statuses.includes(r.status)) errors.push(`${where}: status ${r.status} is not declared for ${op}`);\n      else seen.statuses', '      seen.statuses'),
  M('V64', 'an unknown way in passes', V, "        else { errors.push(`${where}: unknown way in ${st.via}`); return; }", '        else return;'),
  M('V65', 'an unknown peek passes', V, "        if (!list) { errors.push(`${where}: unknown peek ${st.what}`); break; }", '        if (!list) break;'),
  M('V66', 'the invariants are not checked', V, '    for (const m of d.invariants()) errors.push(`${where}: ${m}`);\n', ''),
  M('V67', 'a peek item is not compared', V, "        (e.items ?? []).forEach((want, k) => { if (!subset(want, list[k])) errors.push(", "        (e.items ?? []).forEach((want, k) => { if (false) errors.push("),
  M('V68', 'an answer body is not compared', V, "        if (e.body && !subset(e.body, r.body)) errors.push(`${where}: expected ${JSON.stringify(e.body)}, got ${JSON.stringify(r.body)}`);\n        const records", '        const records'),
];

// On a pull request (MUTATION_BASE set) only the mutants on changed lines run; otherwise every mutant does.
const SELECTED = selectChanged(MUTANTS, {
  fileOf: (m) => repoPath(m.file, ROOT),
  patternsOf: (m) => m.edits.map(([from]) => from),
  always: ['scripts/mutation-access-tokens.mjs', 'access-tokens-check.test.mjs', 'scripts/access-tokens/world.mjs', 'session-lookup/v1/openapi.yaml'].map((p) => repoPath(p, ROOT)),
});
if (SELECTED.length === 0) { console.log('no mutants in the changed code; nothing to run'); process.exit(0); }

const WORKERS = Number(process.env.MUTATION_WORKERS ?? 4);

/** Runs the test file in a directory; returns the names of the tests that failed. */
const runTests = makeTestRunner('access-tokens-check.test.mjs');

// Every pattern must occur exactly once, checked before anything runs.
const bad = [];
const ids = new Set();
for (const m of MUTANTS) {
  if (ids.has(m.id)) bad.push(`${m.id}: the id repeats`);
  ids.add(m.id);
  let text = readFileSync(join(ROOT, m.file), 'utf8');
  for (const [from, to] of m.edits) {
    const n = text.split(from).length - 1;
    if (n !== 1) bad.push(`${m.id}: pattern occurs ${n} times, not once: ${from.slice(0, 70)}`);
    else text = text.replace(from, () => to);
  }
}
if (bad.length) { console.error(bad.join('\n')); process.exit(2); }
if (process.env.MUTATION_CHECK_ONLY) { console.log(`${MUTANTS.length} mutants, every pattern occurs once`); process.exit(0); }

// Each worker owns a copy of the contracts directory, so the real files are never edited and a killed run leaves nothing behind.
const copies = Array.from({ length: WORKERS }, (_, k) => {
  const dir = mkdtempSync(join(tmpdir(), `mut-at-${k}-`));
  cpSync(ROOT, dir, { recursive: true, filter: (s) => !s.includes('node_modules') });
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'));
  return dir;
});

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
