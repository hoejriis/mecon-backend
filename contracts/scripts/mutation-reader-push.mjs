#!/usr/bin/env node
/**
 * Mutation check for the Reader API Web Push: the reference Backend (reader-push-reference.mjs), the validator that
 * executes the cases (validate-reader-push.mjs), the replayer's and the static validator's handling of the `observe`
 * step, the published OpenAPI document, the world and the cases. A check that nothing catches when broken proves
 * nothing, so each rule is broken once.
 * Run from contracts/:   node scripts/mutation-reader-push.mjs
 *
 * It runs the unmutated tests first as a control and aborts if they fail. Each mutant then breaks one rule in the
 * source (the pattern must occur exactly once), in a private copy of this directory, and runs
 * `node --test reader-push-check.test.mjs`. A mutant counts as killed only when the run names at least one failing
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
const R = 'reader-push-reference.mjs';
const V = 'validate-reader-push.mjs';
const RP = 'validate-reader-chat-send.mjs';
const SV = 'validate-reader-cases.mjs';
const API = 'reader-api/v1/openapi.yaml';
const WORLDS = 'reader-api/v1/cases/worlds.json';
const CASES = 'reader-api/v1/cases/push.json';
const m = (id, description, file, ...edits) => ({ id, description, file, edits });

/** @type {Array<{id:string, description:string, file:string, edits:Array<[string,string]>}>} */
const MUTANTS = [
  // the endpoint allowlist
  m('e1', 'an http endpoint is allowed', R, ["if (u.protocol !== 'https:' || u.username", "if (!['https:', 'http:'].includes(u.protocol) || u.username"]),
  m('e2', 'an endpoint may carry user information', R, ["u.protocol !== 'https:' || u.username || u.password || u.hash", "u.protocol !== 'https:' || u.hash"]),
  m('e3', 'an endpoint may carry a fragment', R, ["|| u.hash || endpoint.includes('#')) return null;", ") return null;"]),
  m('e4', 'an endpoint may name another port', R, ["if (u.port && u.port !== '443') return null;", ''] ),
  m('e5', 'any host is allowed', R, ['if (!hosts.includes(u.hostname)) return null;', '']),
  m('e6', 'a host that ends with an allowed host is allowed', R, ['if (!hosts.includes(u.hostname)) return null;', 'if (!hosts.some((h) => u.hostname.endsWith(h))) return null;']),
  m('e7', 'an endpoint may be longer than 2048 characters', R, ['export const ENDPOINT_MAX = 2048;', 'export const ENDPOINT_MAX = 4096;']),
  m('e8', 'a refused endpoint is answered invalid, not push_endpoint_rejected', R, ["if (!origin) return err(422, 'push_endpoint_rejected');", "if (!origin) return err(422, 'invalid');"]),
  // the payload
  m('p1', 'the payload limit is 4000 bytes', R, ['export const PAYLOAD_MAX = 3000;', 'export const PAYLOAD_MAX = 4000;']),
  m('p2', 'a long text is never cut', R, ['  if (size(text) <= PAYLOAD_MAX) return { text, truncated: false };', '  return { text, truncated: false };']),
  m('p3', 'a cut text is not marked truncated', R, ["  return { text: chars.slice(0, lo).join(''), truncated: true };", "  return { text: chars.slice(0, lo).join(''), truncated: false };"]),
  m('p4', 'the text is cut by UTF-16 units, which can split a character', R, ['  const chars = [...text];', "  const chars = text.split('');"]),
  m('p5', 'the cut keeps one character too many', R, ['if (size(chars.slice(0, mid).join(\'\')) <= PAYLOAD_MAX) lo = mid; else hi = mid - 1; }', 'if (size(chars.slice(0, mid).join(\'\')) <= PAYLOAD_MAX) lo = mid; else hi = mid - 1; }\n  lo = Math.min(chars.length, lo + 1);']),
  m('p6', 'sizes are counted in UTF-16 units, not UTF-8 bytes', R, ['const bytes = (s) => new TextEncoder().encode(s).length;', 'const bytes = (s) => s.length;']),
  m('p7', 'the sender label is the identity, not the sender', R, ["const label = kind === 'contact' ? this.world.contacts[args.peer].display_name : args.sender_label;", "const label = this.world.identities[args.identity].display_name;"]),
  m('p8', 'a push carries the subscription keys', R, ["const payload = { ...base, text: fit.text, truncated: fit.truncated };", "const payload = { ...base, text: fit.text, truncated: fit.truncated, auth: [...this.subs.values()].find((s) => s.user === user)?.keys.auth };"]),
  m('p9', 'a message push has normal urgency', R, ["{ topic: this.topic(user, conv), urgency: 'high', ttl: TTL_MAX }", "{ topic: this.topic(user, conv), urgency: 'normal', ttl: TTL_MAX }"]),
  m('p10', 'the TTL is a week', R, ['export const TTL_MAX = 86400;', 'export const TTL_MAX = 604800;']),
  // the Topic
  m('t1', 'the Topic is the conversation id', R, ["topic(user, conv) { return createHmac('sha256', this.secret).update(`${user}|${conv.key}`).digest('base64url').slice(0, TOPIC_LENGTH); }", 'topic(user, conv) { return conv.id; }']),
  m('t2', 'the Topic is the same for every user', R, ["update(`${user}|${conv.key}`)", 'update(`${conv.key}`)']),
  m('t3', 'the Topic is the same for every conversation', R, ["update(`${user}|${conv.key}`)", 'update(`${user}`)']),
  m('t4', 'the Topic is 43 characters', R, ['export const TOPIC_LENGTH = 32;', 'export const TOPIC_LENGTH = 43;']),
  m('t5', 'a test push carries a Topic', R, ["{ topic: null, urgency: 'normal', ttl: TTL_MAX }", "{ topic: 'test', urgency: 'normal', ttl: TTL_MAX }"]),
  // when a push goes out
  m('w1', 'a muted conversation is still pushed', R, ['    if (p.muted.includes(conv.id)) return;\n', '']),
  m('w2', 'direct messages are pushed when switched off', R, ["if (conv.kind === 'contact' ? !p.direct : !p.channels) return;", "if (conv.kind === 'contact' ? false : !p.channels) return;"]),
  m('w3', 'channel messages are pushed by default', R, ["this.prefs.set(user, { direct: true, channels: false, muted: [], revision: 0 });", "this.prefs.set(user, { direct: true, channels: true, muted: [], revision: 0 });"]),
  m('w4', 'direct messages are off by default', R, ["this.prefs.set(user, { direct: true, channels: false, muted: [], revision: 0 });", "this.prefs.set(user, { direct: false, channels: false, muted: [], revision: 0 });"]),
  m('w5', "every subscription is pushed, not only the user's", R, ['for (const s of [...this.subs.values()]) if (s.user === user) this.deliver(', 'for (const s of [...this.subs.values()]) this.deliver(']),
  m('w6', 'only the first subscription is pushed', R, ['for (const s of [...this.subs.values()]) if (s.user === user) this.deliver(', 'for (const s of [...this.subs.values()].filter((x) => x.user === user).slice(0, 1)) this.deliver(']),
  m('w7', "the user's own message is pushed", R, ["      this.inbound(user, conv, msg, label);\n      return;\n    }\n    super.action(name, args);", "      this.inbound(user, conv, msg, label);\n      return;\n    }\n    if (name === 'observe-outbound') { super.action(name, args); const user = Object.keys(this.world.users).find((u) => this.world.users[u].identities.includes(args.identity)); const conv = this.conversation(user, args.identity, 'contact', args.peer); this.inbound(user, conv, { text: args.text }, 'self'); return; }\n    super.action(name, args);"]),
  m('w8', 'a gone endpoint keeps its subscription', R, ['if (this.gone.has(sub.endpoint)) { this.subs.delete(sub.id); return false; }', 'if (this.gone.has(sub.endpoint)) return false;']),
  m('w9', 'a gone endpoint is still recorded as pushed', R, ['if (this.gone.has(sub.endpoint)) { this.subs.delete(sub.id); return false; }', 'if (this.gone.has(sub.endpoint)) this.subs.delete(sub.id);']),
  m('w10', 'a delivery does not set last_delivered_at', R, ['    sub.lastDelivered = NOW;\n', '']),
  // subscriptions and sessions
  m('s1', 'a renewed session loses its subscription', R, ['for (const s of this.subs.values()) if (s.sid === old) s.sid = fresh;', 'for (const [id, s] of this.subs) if (s.sid === old) this.subs.delete(id);']),
  m('s2', 'an ended session keeps its subscription', R, ['    for (const [id, s] of this.subs) if (s.sid === sid) this.subs.delete(id);\n    this.sid.delete(client);', '    this.sid.delete(client);']),
  m('s3', 'an ended session takes every subscription of the user', R, ['for (const [id, s] of this.subs) if (s.sid === sid) this.subs.delete(id);', 'for (const [id, s] of this.subs) if (s.user === this.sessions.get(client)) this.subs.delete(id);']),
  m('s4', 'logout does not end the session', R, ["else { this.endSession(client); res = { status: 204, body: null }; }", "else { this.sessions.delete(client); res = { status: 204, body: null }; }"]),
  m('s5', 'an endpoint another user holds is refused instead of moved', R, ['    if (held) this.subs.delete(held.id); // the browser changed hands', "    if (held) return err(409, 'conflict'); // the browser changed hands"]),
  m('s6', 'an endpoint another user holds is shared by both', R, ['    if (held) this.subs.delete(held.id); // the browser changed hands', '    if (held) held.endpoint = `${held.endpoint}?`; // the browser changed hands']),
  m('s7', 'the same endpoint again makes a second subscription', R, ['    if (held && held.user === user) {', '    if (held && held.user === user && false) {']),
  m('s8', 'a repeat registration keeps the old session', R, ['      held.sid = this.sid.get(client);\n', '']),
  m('s9', 'a repeat registration keeps the old keys', R, ['      held.keys = { ...b.keys };\n', '']),
  m('s10', 'a repeat registration answers 201', R, ['      return ok(200, this.subBody(held, client));', '      return ok(201, this.subBody(held, client));']),
  m('s11', 'current is always true', R, ['current: s.sid === this.sid.get(client),', 'current: true,']),
  m('s12', "another user's subscription can be deleted", R, ['return s && s.user === user ? s : null;', 'return s ?? null;']),
  m('s13', 'a stale key id is accepted', R, ["if (b.key_id !== undefined && b.key_id !== this.keyId()) return err(422, 'invalid');", '']),
  m('s14', 'an auth secret of any length is accepted', R, ['const B64_22 = /^[A-Za-z0-9_-]{22}$/;', 'const B64_22 = /^[A-Za-z0-9_-]{1,64}$/;']),
  m('s19', 'a p256dh with another prefix than 0x04 is accepted', R, ["if (raw.length !== 65 || raw[0] !== 0x04) return false;", 'if (raw.length !== 65) return false;']),
  m('s20', 'a p256dh coordinate at or above the field prime is accepted', R, ['  if (x >= P256_P || y >= P256_P) return false;\n', '']),
  m('s21', 'a p256dh off the curve is accepted', R, ['  return (y * y - (x * x * x - 3n * x + P256_B)) % P256_P === 0n;', '  return true;']),
  m('s22', 'a registration checks only the shape of the p256dh', R, ["    if (!isP256Point(b.keys.p256dh)) return err(422, 'invalid');\n", '']),
  m('s15', 'a subscription carries its keys in the answer', R, ['return { id: s.id, endpoint_origin: s.origin,', 'return { id: s.id, keys: s.keys, endpoint_origin: s.origin,']),
  m('s16', 'the key rotation changes nothing', R, ["if (name === 'rotate-push-key') { this.keyN += 1; return; }", "if (name === 'rotate-push-key') return;"]),
  // the test push and the throttle
  m('x1', 'a throttled test push is still sent', R, ["if (this.pushSwitches.push_throttle === 'on') return throttled();\n    this.deliver(", "const thr = this.pushSwitches.push_throttle === 'on';\n    this.deliver("]),
  m('x2', 'a throttled answer has no Retry-After', R, ["const throttled = () => ({ status: 429, headers: { 'retry-after': '30' },", 'const throttled = () => ({ status: 429, headers: {},']),
  m('x3', 'a test push follows the preferences', R, ["if (this.pushSwitches.push_throttle === 'on') return throttled();\n", "if (this.pushSwitches.push_throttle === 'on') return throttled();\n    if (!this.prefsOf(user).direct) return ok(202, { subscription_id: s.id, accepted_at: NOW });\n"]),
  // the preferences
  m('q1', 'a no-op change raises the revision', R, ['if (changed) Object.assign(p, next, { revision: p.revision + 1 });', 'Object.assign(p, next, { revision: p.revision + 1 });']),
  m('q2', 'a stale expected revision is applied', R, ["if ('expected_revision' in b && b.expected_revision !== p.revision) return err(409, 'revision_conflict');", '']),
  m('q3', "a mute may name another user's conversation", R, ['      if (!m.every((id) => mine.has(id))) return err(422, \'invalid\');\n', '']),
  m('q4', 'a mute list may repeat an id', R, ['new Set(m).size !== m.length || ', '']),
  m('q5', 'a mute list may hold 501 ids', R, ['export const MUTE_MAX = 500;', 'export const MUTE_MAX = 501;']),
  m('q6', 'an empty change is accepted', R, ["if (!['direct', 'channels', 'muted_conversation_ids'].some((k) => k in b)) return err(422, 'invalid');", '']),
  // the capability
  m('c1', 'with Web Push off the operations are still served', R, ["else if (!this.pushOn()) res = err(404, 'not_found');\n", '']),
  m('c2', 'the session never advertises Web Push', R, ["res.body.capabilities.web_push = this.pushOn() ? 'available' : 'unavailable';", "res.body.capabilities.web_push = 'unavailable';"]),
  m('c3', 'a write needs no CSRF token', R, ["else if (PUSH_WRITE_OPERATIONS.includes(req.operation) && ['wrong', 'absent'].includes(req.csrf)) res = err(403, 'csrf_failed');\n", '']),
  m('c4', 'a write from a foreign origin is accepted', R, ["else if (PUSH_WRITE_OPERATIONS.includes(req.operation) && req.origin === 'foreign') res = err(403, 'origin_rejected');\n", '']),
  m('c5', 'the preferences change needs no CSRF token', R, ["export const PUSH_WRITE_OPERATIONS = ['createPushSubscription', 'deletePushSubscription', 'testPushSubscription', 'updatePushPreferences'];", "export const PUSH_WRITE_OPERATIONS = ['createPushSubscription', 'deletePushSubscription', 'testPushSubscription'];"]),
  // the invariants
  m('i1', 'the invariant does not look for a key in a push', R, ["if (body.includes(p._keys.auth) || body.includes(p._keys.p256dh)) out.push('a push carries a subscription key');", '']),
  m('i2', 'the invariant does not check the Topic', R, ["if (p.topic !== null && (typeof p.topic !== 'string' || p.topic.length > TOPIC_LENGTH || ids.some((id) => p.topic.includes(id)))) out.push('a Topic that is not opaque');", '']),
  m('i3', 'the invariant does not check the size', R, ["if (p.bytes > PAYLOAD_MAX) out.push(`a push of ${p.bytes} bytes`);", '']),
  m('i4', 'the invariant lets a subscription outlive its session', R, ["if (!live.has(s.sid)) out.push(`a subscription outlives its session (${s.id})`);", '']),
  m('i5', 'the invariant lets a subscription name any endpoint', R, ["if (!allowedEndpoint(s.endpoint, this.hosts)) out.push(`a subscription to an endpoint the Backend may not call (${s.endpoint})`);", '']),
  m('i6', 'the invariant does not check whose conversation a push is for', R, ["if (!conv || conv.user !== p.user) out.push('a push for a conversation its user cannot read');", '']),
  m('i7', 'the invariant does not look for the auth secret in answers', R, ["for (const body of this.sent) for (const s of this.allKeys()) if (body.includes(s.auth)) out.push('a subscription auth secret appears in an answer');", '']),
  m('i8', 'the invariants are not run', R, ['invariantErrors() { return [...super.invariantErrors(), ...this.pushLeaks(), ...this.subscriptionInvariants()]; }', 'invariantErrors() { return [...super.invariantErrors()]; }']),
  // the validator
  m('v1', 'the validator does not require push_endpoint_rejected to be asserted', V, ["for (const code of ['push_endpoint_rejected', 'revision_conflict',", "for (const code of ['revision_conflict',"]),
  m('v2', 'the validator does not require renew-session', V, ["for (const a of ['receive-direct', 'receive-channel', 'renew-session',", "for (const a of ['receive-direct', 'receive-channel',"]),
  m('v3', 'the validator does not require the throttle switch', V, ["for (const sw of ['web_push', 'push_throttle'])", "for (const sw of ['web_push'])"]),
  m('v4', 'the validator does not require each observed field', V, ["for (const f of PUSH_FIELDS.filter((f) => f !== '/bytes')) if (!observedWhere.has(f))", "for (const f of []) if (!observedWhere.has(f))"]),
  m('v5', 'the validator does not require logout', V, ['for (const op of [...PUSH_OPERATIONS, \'logout\'])', 'for (const op of PUSH_OPERATIONS)']),
  m('v6', 'the validator does not require each write refused for a foreign origin', V, ["for (const mode of ['csrf:wrong', 'origin:foreign'])", "for (const mode of ['csrf:wrong'])"]),
  m('v7', 'the validator ignores a mismatch between the declared fields and the reference', V, ["if (declared.join() !== PUSH_FIELDS.join()) fail(", "if (false) fail("]),
  m('v8', 'the validator ignores the replay errors', V, ['    for (const e of errors) fail(e);\n', '']),
  // the replayer's observe step
  m('r1', 'the replayer ignores an observe count', RP, ["if (e.count !== undefined && list.length !== e.count) errors.push(", "if (false) errors.push("]),
  m('r2', 'the replayer ignores an observe match', RP, ["if (!met) errors.push(`${at(i)}: ${n} ${s.observe} match", "if (false) errors.push(`${at(i)}: ${n} ${s.observe} match"]),
  m('r3', 'the replayer reads at_least as at most', RP, ["const met = m.count !== undefined ? n === m.count : n >= m.at_least;", "const met = m.count !== undefined ? n === m.count : n <= m.at_least;"]),
  // the static validator's observe step
  m('o1', 'the static validator accepts an unknown observable', SV, ["if (!o) { fail(`${at}: unknown observable ${s.observe}`); return; }", 'if (!o) return;']),
  m('o2', 'the static validator accepts a world that does not offer the observable', SV, ["if (!(world?.observables ?? []).includes(s.observe)) fail(", "if (false) fail("]),
  m('o3', 'the static validator accepts an undeclared field', SV, ["for (const k of Object.keys(m.where)) if (!o.fields.includes(k)) fail(", "for (const k of Object.keys(m.where)) if (false) fail("]),
  m('o4', 'the static validator accepts an observe match not on the list itself', SV, ["if (m.at !== '') fail(`${at}: an observe match is on the list itself (at \"\")`);", '']),
  m('o5', 'the static validator accepts a lone count 0', SV, ["if (ms.some((m) => m.count === 0) && !(s.expect.count >= 1 || ms.some((m) => m.at_least >= 1 || m.count >= 1))) fail(", "if (false) fail("]),
  m('o6', 'the static validator does not check captures used by an observe step', SV, ["          use(s.expect, 'expect');\n          return;\n        }\n        if (s.action) {", "          return;\n        }\n        if (s.action) {"]),
  // the published document
  m('d1', 'the document version is not the one the cases name', API, ['version: 1.0.0-draft.29', 'version: 1.0.0-draft.30']),
  m('d2', 'the auth secret is not write-only', API, ["description: 'The 16-byte authentication secret, unpadded base64url (RFC 8291). Write-only.', writeOnly: true }", "description: 'The 16-byte authentication secret, unpadded base64url (RFC 8291).' }"]),
  m('d3', 'the endpoint is unbounded', API, ['          minLength: 9\n          maxLength: 2048\n', '          minLength: 9\n']),
  m('d4', 'a test payload may carry text', API, ["            kind: { type: string, const: test }\n            sent_at: { $ref: '#/components/schemas/Timestamp' }", "            kind: { type: string, const: test }\n            text: { type: string }\n            sent_at: { $ref: '#/components/schemas/Timestamp' }"]),
  m('d5', 'a message payload need not name its conversation', API, ['          required: [v, kind, conversation_id, conversation_kind, sender_label, text, truncated, sent_at]', '          required: [v, kind, sender_label, text, truncated, sent_at]']),
  m('d6', 'a subscription answer may carry the keys', API, ['      required: [id, endpoint_origin, current, created_at, last_delivered_at]\n      additionalProperties: false\n      properties:\n        id: { $ref: \'#/components/schemas/OpaqueId\' }', '      required: [id, endpoint_origin, current, created_at, last_delivered_at]\n      additionalProperties: false\n      properties:\n        keys: { type: object }\n        id: { $ref: \'#/components/schemas/OpaqueId\' }']),
  m('d7', 'the mute list is unbounded', API, ['        muted_conversation_ids:\n          type: array\n          maxItems: 500\n          uniqueItems: true\n          items: { $ref: \'#/components/schemas/OpaqueId\' }\n          description: Conversations never pushed', '        muted_conversation_ids:\n          type: array\n          uniqueItems: true\n          items: { $ref: \'#/components/schemas/OpaqueId\' }\n          description: Conversations never pushed']),
  m('d9', 'the preferences change takes no CSRF token', API, ["      parameters:\n        - $ref: '#/components/parameters/Csrf'\n        - $ref: '#/components/parameters/RequestId'\n      requestBody:\n        required: true\n        content:\n          application/json:\n            schema: { $ref: '#/components/schemas/PushPreferencesUpdate' }", "      parameters:\n        - $ref: '#/components/parameters/RequestId'\n      requestBody:\n        required: true\n        content:\n          application/json:\n            schema: { $ref: '#/components/schemas/PushPreferencesUpdate' }"]),
  // the world and the cases
  m('k1', 'the allowlist also names an outside host', WORLDS, ['"push_hosts": [\n        "push.example.test",\n        "updates.example.test"\n      ],', '"push_hosts": [\n        "push.example.invalid",\n        "push.example.test",\n        "updates.example.test"\n      ],']),
  m('k2', 'the world declares one push field fewer', WORLDS, ['        "/bytes"\n      ],', '      ],']),
  m('k3', 'the direct message case expects no text', CASES, ['"/text":"new from bob (synthetic)","/truncated":false', '"/truncated":false']),
  m('k4', 'the key case refuses a real point instead of one off the curve', CASES, ['"p256dh":"BHNjNJgPWxZTziLOOZ0f2tinUnw0cYcR7mIY5-LAAhHwzu08Pd8tdalBcTFF7-YJvL2UprYsK_ALGrYbwOrW0Gg"', '"p256dh":"BKB6tuTh-DtgJq9ILu_ildvHJvNIobYU25IltCsKAKQm34LdxKKcHHK4CRA34RYVG6-xxYU57411Gm8hdbHXjqI"']),
];

// On a pull request (MUTATION_BASE set) only the mutants on changed lines run; otherwise every mutant does.
const SELECTED = selectChanged(MUTANTS, {
  fileOf: (m) => repoPath(m.file, ROOT),
  patternsOf: (m) => m.edits.map(([from]) => from),
  always: ['scripts/mutation-reader-push.mjs', 'reader-push-check.test.mjs'].map((p) => repoPath(p, ROOT)),
});
if (SELECTED.length === 0) { console.log('no mutants in the changed code; nothing to run'); process.exit(0); }

const WORKERS = Number(process.env.MUTATION_WORKERS ?? 4);

/** Runs the test file in a directory; returns the names of the tests that failed. */
const runTests = makeTestRunner('reader-push-check.test.mjs');

// Each worker owns a copy of the contracts directory, so the real files are never edited and a killed run leaves nothing behind.
const copies = Array.from({ length: WORKERS }, (_, k) => {
  const dir = mkdtempSync(join(tmpdir(), `mut-rp-${k}-`));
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
