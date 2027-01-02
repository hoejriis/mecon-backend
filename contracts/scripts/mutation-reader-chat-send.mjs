#!/usr/bin/env node
/**
 * Mutation check for the Reader API chat send extensions: the reference Backend (reader-chat-send-reference.mjs), the
 * validator that executes the cases (validate-reader-chat-send.mjs), the published OpenAPI documents (the Reader API's
 * and the reader-core copies of its shared schemas), the world and the cases. A check that nothing catches when broken
 * proves nothing, so each rule is broken once.
 * Run from contracts/:   node scripts/mutation-reader-chat-send.mjs
 *
 * It runs the unmutated tests first as a control and aborts if they fail. Each mutant then breaks one rule in the
 * source (the pattern must occur exactly once), in a private copy of this directory, and runs
 * `node --test reader-chat-send-check.test.mjs`. A mutant counts as killed only when the run names at least one failing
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
const R = 'reader-chat-send-reference.mjs';
const V = 'validate-reader-chat-send.mjs';
const API = 'reader-api/v1/openapi.yaml';
const CORE = 'reader-core/v1/openapi.yaml';
const WORLDS = 'reader-api/v1/cases/worlds.json';
const m = (id, description, file, ...edits) => ({ id, description, file, edits });

/** @type {Array<{id:string, description:string, file:string, edits:Array<[string,string]>}>} */
const MUTANTS = [

  // bytes and the budget
  m('b1', 'text is counted in characters, not UTF-8 bytes', R, ["new TextEncoder().encode(s).length", "s.length"]),
  m('b2', 'the budget leaves the framing out', R, ["const max = r.native_payload_bytes - overhead.sender_label_bytes - overhead.scope_bytes - overhead.framing_bytes;", "const max = r.native_payload_bytes - overhead.sender_label_bytes - overhead.scope_bytes;"]),
  m('b3', 'the budget leaves the region scope out', R, ["const max = r.native_payload_bytes - overhead.sender_label_bytes - overhead.scope_bytes - overhead.framing_bytes;", "const max = r.native_payload_bytes - overhead.sender_label_bytes - overhead.framing_bytes;"]),
  m('b4', 'the budget leaves the sender label out', R, ["const max = r.native_payload_bytes - overhead.sender_label_bytes - overhead.scope_bytes - overhead.framing_bytes;", "const max = r.native_payload_bytes - overhead.scope_bytes - overhead.framing_bytes;"]),
  m('b5', 'a direct message carries the sender label too', R, ["kind === 'channel' ? textBytes(identity.sender_label) + r.label_separator_bytes : 0,", "textBytes(identity.sender_label) + r.label_separator_bytes,"]),
  m('b6', 'the sender label has no separator', R, ["textBytes(identity.sender_label) + r.label_separator_bytes", "textBytes(identity.sender_label)"]),
  m('b7', 'the stated scope overhead is always 0', R, ["scope_bytes: scope.scope_bytes,", "scope_bytes: 0,"]),
  m('b8', 'the stated unit is characters', R, ["return { unit: 'bytes', encoding: 'utf-8', max_bytes: max,", "return { unit: 'characters', encoding: 'utf-8', max_bytes: max,"]),
  m('b9', 'the stated encoding is utf-16', R, ["return { unit: 'bytes', encoding: 'utf-8', max_bytes: max,", "return { unit: 'bytes', encoding: 'utf-16', max_bytes: max,"]),
  m('b10', 'the framing overhead is stated as 0', R, ["framing_bytes: r.framing_bytes,\n  };", "framing_bytes: 0,\n  };"]),
  // scopes
  m('s1', 'the scopes are ordered widest first', R, ["sort((a, b) => a[1].breadth - b[1].breadth)", "sort((a, b) => b[1].breadth - a[1].breadth)"]),
  m('s4', 'a send that names a scope the target cannot use is sent in the default scope', R, ["if (!scope) return err(422, 'scope_not_available');\n      const budget", "if (!scope) scope = scopes[0];\n      const budget"]),
  m('s5', 'a send that names a scope the target cannot use is sent in the widest scope', R, ["scopes.find((s) => this.idOf(`scope/${s.name}`, 'scp') === b.scope_id);\n      if (!scope)", "scopes.find((s) => this.idOf(`scope/${s.name}`, 'scp') === b.scope_id) ?? scopes.at(-1);\n      if (!scope)"]),
  m('s7', 'the budget is checked against the default scope, not the named one', R, ["const budget = budgetFor(this.world, ident, b.target.kind, scope);", "const budget = budgetFor(this.world, ident, b.target.kind, scopes[0]);"]),
  m('s8', 'the attempt reports the default scope, not the one it was accepted in', R, ["scope: scope ? this.idOf(`scope/${scope.name}`, 'scp') : null }", "scope: scope ? this.idOf(`scope/${scopesFor(this.world, b.target.kind)[0].name}`, 'scp') : null }"]),
  m('s9', 'an attempt does not report its scope', R, ["if (this.extensions && rec.scope) out.scope_id = rec.scope;", ""]),
  // the budget refusal
  m('o1', 'the budget is measured in characters', R, ["const used = textBytes(b.content.text);", "const used = b.content.text.length;"]),
  m('o2', 'a text exactly at the budget is refused', R, ["if (used > budget.max_bytes)", "if (used >= budget.max_bytes)"]),
  m('o3', 'a text one byte over the budget is accepted', R, ["if (used > budget.max_bytes)", "if (used > budget.max_bytes + 1)"]),
  m('o4', 'the over-budget refusal carries no budget', R, ["{ budget, used_bytes: used }", "{ used_bytes: used }"]),
  m('o5', 'the over-budget refusal carries no byte count', R, ["{ budget, used_bytes: used }", "{ budget }"]),
  m('o6', 'every refusal is retryable', R, ["retryable: false, ...extra }", "retryable: true, ...extra }"]),
  m('o7', 'an over-budget text is recorded in the history before it is refused', R, ["if (used > budget.max_bytes) return err(422, 'over_budget', { budget, used_bytes: used });", "if (used > budget.max_bytes) { this.addMessage(this.conversation(user, ident.name, b.target.kind, r.tname), { direction: 'outbound', text: b.content.text, sourcePath: 'backend', attemptId: null }); return err(422, 'over_budget', { budget, used_bytes: used }); }"]),
  m('o8', 'an over-budget text is transmitted before it is refused', R, ["if (used > budget.max_bytes) return err(422, 'over_budget', { budget, used_bytes: used });", "if (used > budget.max_bytes) { this.radio.push({ key }); return err(422, 'over_budget', { budget, used_bytes: used }); }"]),
  // identities
  m('i1', 'a delegated identity is treated as one that may send when it has a device', R, ["if (!this.extensions) return identity.can_send ? 'authorized' : 'receive_only';\n    return identity.send_authorization;", "if (!this.extensions) return identity.can_send ? 'authorized' : 'receive_only';\n    return identity.device ? 'authorized' : identity.send_authorization;"]),
  m('i2', 'an identity with no device is reported as receive-only', R, ["if (!this.extensions) return identity.can_send ? 'authorized' : 'receive_only';\n    return identity.send_authorization;", "if (!this.extensions) return identity.can_send ? 'authorized' : 'receive_only';\n    return identity.send_authorization === 'device_absent' ? 'receive_only' : identity.send_authorization;"]),
  m('i3', 'the refusal of a receive-only identity names the wrong reason', R, ["const denial = (auth) => err(403, auth === 'receive_only' ? 'identity_receive_only' : 'identity_device_absent');", "const denial = (auth) => err(403, auth === 'receive_only' ? 'identity_device_absent' : 'identity_receive_only');"]),
  m('i4', 'the refusal of a receive-only identity is a 404', R, ["const denial = (auth) => err(403,", "const denial = (auth) => err(404,"]),
  m('i5', 'a send as an identity that may not send is accepted', R, ["      if (auth !== 'authorized') return denial(auth);\n    } else if", "    } else if"]),
  m('i6', 'a send as an identity that may not send goes out as the primary identity', R, ["      if (auth !== 'authorized') return denial(auth);\n    } else if", "      if (auth !== 'authorized') ident = this.primaryOf(user);\n    } else if"]),
  m('i7', 'a send is recorded under the primary identity whichever one is named', R, ["identity: ident.name, clientAttemptId: b.client_attempt_id, scope:", "identity: this.primaryOf(user).name, clientAttemptId: b.client_attempt_id, scope:"]),
  m('i8', 'another user\'s identity is resolved', R, ["const ident = this.identitiesOf(user).find((i) => this.idOf(i.name, 'idn') === identityId);", "const ident = Object.keys(this.world.identities).map((n) => ({ name: n, ...this.world.identities[n] })).find((i) => this.idOf(i.name, 'idn') === identityId);"]),
  m('i9', 'a target of another fleet is resolved', R, ["    if (!tname) return { fail: err(404, 'not_found') };\n    return { ident, tname };", "    return { ident, tname: tname ?? this.nameOf(target?.id) };"]),
  m('i10', 'every identity is listed as primary', R, ["out.primary = this.primaryOf(user)?.name === i.name;", "out.primary = true;"]),
  m('i11', 'no identity is listed as primary', R, ["out.primary = this.primaryOf(user)?.name === i.name;", "out.primary = false;"]),
  m('i12', 'can_send is true for every identity', R, ["can_send: this.authorization(i) === 'authorized' && this.switches.sending !== 'off' };", "can_send: true };"]),
  m('i12c', 'a case expects the direct path not permitted while sending is off', 'reader-api/v1/cases/paths.json', ['"/can_send": false, "/paths/backend": "unavailable", "/paths/direct": "permitted"}, "count": 2}', '"/can_send": false, "/paths/backend": "unavailable", "/paths/direct": "not_permitted"}, "count": 2}']),
  m('i12b', 'can_send ignores the sending switch', R, ["can_send: this.authorization(i) === 'authorized' && this.switches.sending !== 'off' };", "can_send: this.authorization(i) === 'authorized' };"]),
  m('i13', 'the listed paths swap the Backend and the direct path', R, ["out.paths = { backend: p.backend.state, direct: p.direct.state };", "out.paths = { backend: p.direct.state === 'permitted' ? 'available' : 'unavailable', direct: 'permitted' };"]),
  m('i14', 'the send authorization is not listed', R, ["out.send_authorization = this.authorization(i);", ""]),
  m('i15', 'the Backend path stays available when sending is switched off', R, [": this.switches.sending === 'off' ? { state: 'unavailable', reason: 'sending_disabled' } : { state: 'available', reason: null };", ": { state: 'available', reason: null };"]),
  m('i16', 'the direct path follows the sending switch', R, ["const direct = a !== 'authorized' ?", "const direct = a !== 'authorized' || this.switches.sending === 'off' ?"]),
  m('i17', 'the options of a receive-only identity still carry a budget', R, ["if (auth !== 'authorized') return ok(200, { ...base, scope_id: null, scopes: [], budget: null });", "if (auth === 'device_absent') return ok(200, { ...base, scope_id: null, scopes: [], budget: null });"]),
  m('i18', 'the options of an identity that may not send list scopes', R, ["return ok(200, { ...base, scope_id: null, scopes: [], budget: null });", "return ok(200, { ...base, scope_id: null, scopes: scopesFor(this.world, target.kind).map((s) => ({ id: this.idOf(`scope/${s.name}`, 'scp'), label: s.label, breadth: s.breadth, default: s.default })), budget: null });"]),
  // validation
  m('v1', 'a send body with an unknown member is accepted', R, ["!Object.keys(b).every((k) => allowed.includes(k))", "false"]),
  m('v2', 'a draft 11 Backend accepts the new scope member', R, ["const allowed = this.extensions ? [...SEND_MEMBERS, 'scope_id'] : SEND_MEMBERS;", "const allowed = [...SEND_MEMBERS, 'scope_id'];"]),
  m('v4', 'a content of another kind is accepted', R, ["c.kind === 'text' && typeof c.text === 'string'", "typeof c.text === 'string'"]),
  m('v5', 'an empty text is accepted', R, ["c.text.length >= 1;", "c.text.length >= 0;"]),
  m('v6', 'an Idempotency-Key that differs from the attempt id is accepted', R, ["const keyMatches = (req, b) => req.headers?.['Idempotency-Key'] === b.client_attempt_id;", "const keyMatches = () => true;"]),
  m('v7', 'a report accepts the Backend as its local path', R, ["!['ble', 'usb'].includes(b.local_path)", "!['ble', 'usb', 'backend'].includes(b.local_path)"]),
  m('v8', 'a report accepts a status that is not an outcome', R, ["const REPORT_STATUSES = ['transmitted', 'acked', 'timed_out', 'failed', 'unknown'];", "const REPORT_STATUSES = ['transmitted', 'acked', 'timed_out', 'failed', 'unknown', 'queued'];"]),
  m('v10', 'the options accept a target kind that is not one', R, ["!['contact', 'channel'].includes(q.target_kind)", "!q.target_kind"]),
  m('v11', 'the options accept a query with no target', R, ["|| !id64(q.target_id) ||", "||"]),
  // keys, idempotency and the two paths
  m('k1', 'a send for a key that holds a local report is not refused as a path conflict', R, ["      if (held.path !== 'backend') return err(409, 'path_conflict');\n      return held.digest === d ? ok(200, this.attemptBody(held))", "      return held.digest === d ? ok(200, this.attemptBody(held))"]),
  m('k2', 'a report for a key that holds a Backend attempt is not refused as a path conflict', R, ["      if (held.path === 'backend') return err(409, 'path_conflict');\n      return held.digest === d ? ok(200, this.recordBody(held))", "      return held.digest === d ? ok(200, this.recordBody(held))"]),
  m('k3', 'a repeat of a send is answered 201', R, ["return held.digest === d ? ok(200, this.attemptBody(held)) : err(409, 'conflict');", "return held.digest === d ? ok(201, this.attemptBody(held)) : err(409, 'conflict');"]),
  m('k4', 'a changed send under one key is accepted as a repeat', R, ["return held.digest === d ? ok(200, this.attemptBody(held)) : err(409, 'conflict');", "return ok(200, this.attemptBody(held));"]),
  m('k5', 'a repeat of a report is answered 201', R, ["return held.digest === d ? ok(200, this.recordBody(held)) : err(409, 'conflict');", "return held.digest === d ? ok(201, this.recordBody(held)) : err(409, 'conflict');"]),
  m('k6', 'a changed report under one key is accepted as a repeat', R, ["return held.digest === d ? ok(200, this.recordBody(held)) : err(409, 'conflict');", "return ok(200, this.recordBody(held));"]),
  m('k7', 'the body digest follows the order of the keys', R, ["isObj(v) ? `{${Object.keys(v).sort().map(", "isObj(v) ? `{${Object.keys(v).map("]),
  m('k8', 'the body digest ignores nested members', R, ["${JSON.stringify(k)}:${canon(v[k])}", "${JSON.stringify(k)}:${isObj(v[k]) ? '{}' : canon(v[k])}"]),
  m('k9', 'a report is keyed without the caller', R, ["const key = `${user}/${b.client_attempt_id}`;\n    const held = this.attempts.get(key);\n    const d = digest(b);\n    if (held) {\n      if (held.path === 'backend')", "const key = `x/${b.client_attempt_id}`;\n    const held = this.attempts.get(key);\n    const d = digest(b);\n    if (held) {\n      if (held.path === 'backend')"]),
  m('k10', 'a send is transmitted twice', R, ["    this.radio.push({ key: rec.key, via: rec.relay, fleet: this.user(rec.convArgs[0]).fleet });\n", "    this.radio.push({ key: rec.key, via: rec.relay, fleet: this.user(rec.convArgs[0]).fleet }, { key: rec.key });\n"]),
  m('k11', 'an accepted send is never queued for transmission', R, ["    this.radio.push({ key: rec.key, via: rec.relay, fleet: this.user(rec.convArgs[0]).fleet });\n", ""]),
  m('k13', 'a report makes the Backend transmit', R, ["    this.byId.set(rec.id, rec);\n    return ok(201, this.recordBody(rec));", "    this.byId.set(rec.id, rec);\n    this.radio.push({ key });\n    return ok(201, this.recordBody(rec));"]),
  m('k14', 'a report states that the Backend transmitted', R, ["backend_transmissions: 0, created_at", "backend_transmissions: 1, created_at"]),
  m('k15', 'a local record can be read as a Backend attempt', R, ["if (!rec || rec.path !== 'backend' || this.user(user).identities.indexOf(rec.identity) < 0)", "if (!rec || this.user(user).identities.indexOf(rec.identity) < 0)"]),
  m('k19', 'a matched record does not take the message\'s attempt id', R, ["if (seen) { seen.attempt_id = rec.id; rec.messageId = seen.message_id; }", "if (seen) { rec.messageId = seen.message_id; }"]),
  m('k20', 'a matched record says it did not match', R, ["status: b.status, matched: !!seen,", "status: b.status, matched: false,"]),
  m('k21', 'a report of a USB send is given the source path usb', R, ["sourcePath: b.local_path === 'ble' ? 'ble' : 'unknown'", "sourcePath: b.local_path"]),
  m('k22', 'a report as an identity that may not send is accepted', R, ["    const auth = this.authorization(ident);\n    if (auth !== 'authorized') return denial(auth);\n    const conv", "    const auth = this.authorization(ident);\n    const conv"]),
  m('k24', 'the reference stops checking that a key is transmitted at most once', R, ["if (n > 1) out.push(`${key} was transmitted", "if (n > 99) out.push(`${key} was transmitted"]),
  m('k25', 'the reference stops checking that a local key is never transmitted', R, ["if (this.attempts.get(key)?.path !== 'backend') out.push(", "if (this.attempts.get(key)?.path === 'zzz') out.push("]),
  m('k26', 'the reference stops checking that an attempt is in one message only', R, ["for (const [a, n] of seen) if (n > 1)", "for (const [a, n] of seen) if (n > 99)"]),
  m('k27', 'a channel conversation is kept per sending identity', R, ["const ident = kind === 'channel' ? (this.primaryOf(user)?.name ?? identity) : identity;", "const ident = identity;"]),
  m('k28', 'the session does not advertise the extensions', R, ["if (this.extensions) caps.send_extensions = 'available';", ""]),
  m('k29', 'the session says sending is available when it is switched off', R, ["send: this.switches.sending === 'off' ? 'unavailable' : 'available',", "send: 'available',"]),
  m('k30', 'the extension operations answer an older Backend', R, ["if (!this.extensions && ['getSendOptions', 'reportLocalSend'].includes(req.operation)) return err(404, 'not_found');", ""]),
  m('k31', 'a draft 11 Backend lists the new identity members', R, ["    if (this.extensions) {\n      out.primary", "    if (true) {\n      out.primary"]),
  // the history of a transmitted send
  m('h2', 'an echo adds a second copy of the message', R, ["      msg.heard.count += 1;", "      msg.heard.count += 1;\n      this.addMessage(this.conversations.get(rec.convKey), { direction: 'outbound', text: rec.text, sourcePath: 'backend', attemptId: rec.id, packetHash: rec.packetHash });"]),
  m('h3', 'a refused attempt (a path conflict) is listed', R, ["      if (held.path !== 'backend') return err(409, 'path_conflict');\n      return held.digest === d ? ok(200, this.attemptBody(held))", "      if (held.path !== 'backend') { this.addMessage(this.conversation(user, ident.name, b.target.kind, r.tname), { direction: 'outbound', text: b.content.text, sourcePath: 'backend', attemptId: null }); return err(409, 'path_conflict'); }\n      return held.digest === d ? ok(200, this.attemptBody(held))"]),
  m('h5', 'an echo sets the count instead of raising it', R, ["msg.heard.count += 1;", "msg.heard.count = 1;"]),
  m('h6', 'the first echo time is never set', R, ["msg.heard.first_heard_at ??= '2030-01-01T00:00:01Z';", ""]),
  m('h8', 'being heard counts as an acknowledgement', R, ["      msg.heard.count += 1;", "      msg.heard.count += 1;\n      if (rec.kind === 'contact') rec.acked = true;"]),
  m('h9', 'an attempt that is held is transmitted anyway', R, ["    if (this.switches.transmission === 'on') this.tryTransmit(rec);\n    return ok(201, this.attemptBody(rec));", "    this.tryTransmit(rec);\n    return ok(201, this.attemptBody(rec));"]),
  m('h10', 'a queued attempt is shown as transmitted', R, ["status: rec.failed ? 'failed' : rec.held ? 'duty_held' : rec.pending ? 'queued' : rec.acked ? 'acked' : 'transmitted',", "status: rec.failed ? 'failed' : rec.held ? 'duty_held' : rec.acked ? 'acked' : 'transmitted',"]),
  m('h14', 'the packet hash may be any string', API, ["              pattern: '^[0-9A-F]{16}$'", "              pattern: '^[0-9A-F]+$'"]),
  m('h15', 'the reader-core copy of a message lacks the delivery evidence', CORE, ["        heard:\n          description: |\n            Chat extensions. Delivery evidence", "        heard_removed:\n          description: |\n            Chat extensions. Delivery evidence"]),
  m('h16', 'the heard count may be negative', API, ["            count: { type: integer, minimum: 0 }", "            count: { type: integer }"]),
  m('h18', 'the Backend does not normalise a hash it receives from a route', R, ["export const normaliseHash = (h) => h.toUpperCase();", "export const normaliseHash = (h) => h;"]),
  m('h19', 'the Backend stores a hash lowercase', R, ["export const normaliseHash = (h) => h.toUpperCase();", "export const normaliseHash = (h) => h.toLowerCase();"]),
  m('h20', 'an echo reported in lowercase is not normalised before it is the merge key', R, ["const hash = normaliseHash(name === 'observe-echo-lower' ? args.packet_hash.toLowerCase() : args.packet_hash);", "const hash = name === 'observe-echo-lower' ? args.packet_hash.toLowerCase() : args.packet_hash;"]),
  m('h21', 'the packet hash pattern accepts lowercase', API, ["              pattern: '^[0-9A-F]{16}$'", "              pattern: '^[0-9A-Fa-f]{16}$'"]),
  m('s2', 'the default scope is the widest, not the fleet\'s configured one or the narrowest', R, ["const dflt = all.find(([name]) => name === configured) ?? all[0];", "const dflt = all[all.length - 1];"]),
  m('s3', 'a fleet\'s configured default scope is ignored', R, ["const dflt = all.find(([name]) => name === configured) ?? all[0];", "const dflt = all[0];"]),
  m('s6', 'a fleet with no configured default gets the widest scope', R, ["const dflt = all.find(([name]) => name === configured) ?? all[0];", "const dflt = all.find(([name]) => name === configured) ?? all[all.length - 1];"]),
  m('s10', 'the options list the scopes of the other target kind', R, ["const scopes = scopesFor(this.world, target.kind, this.user(user).fleet);\n    const chosen", "const scopes = scopesFor(this.world, 'contact', this.user(user).fleet);\n    const chosen"]),
  m('s11', 'every scope is said to be wider than the default', R, ["wider_than_default: s.breadth > dflt[1].breadth }", "wider_than_default: true }"]),
  m('s12', 'a scope narrower than the default is said to be wider', R, ["wider_than_default: s.breadth > dflt[1].breadth }", "wider_than_default: s.breadth !== dflt[1].breadth }"]),
  m('s13', 'a send with no scope named uses the narrowest scope, not the default', R, ["b.scope_id === undefined ? scopes.find((s) => s.default)", "b.scope_id === undefined ? scopes[0]"]),
  m('s14', 'the options for no scope named describe the narrowest scope, not the default', R, ["q.scope_id === undefined ? scopes.find((s) => s.default)", "q.scope_id === undefined ? scopes[0]"]),
  m('i19', 'the sending switch is checked before the identity is resolved', R, ["    const r = this.resolve(user, b.identity_id, b.target);\n    if (r.fail) return r.fail;\n    if (this.switches.sending === 'off') return err(403, 'sending_disabled');\n", "    if (this.switches.sending === 'off') return err(403, 'sending_disabled');\n    const r = this.resolve(user, b.identity_id, b.target);\n    if (r.fail) return r.fail;\n"]),
  m('k40', 'a held attempt is answered only while sending is switched on', R, ["    if (held) {\n      if (held.path !== 'backend') return err(409, 'path_conflict');\n", "    if (held && this.switches.sending !== 'off') {\n      if (held.path !== 'backend') return err(409, 'path_conflict');\n"]),
  m('k42', 'a held attempt is answered only while the identity and the target are still the caller\'s', R, ["    if (held) {\n      if (held.path !== 'backend') return err(409, 'path_conflict');\n", "    if (held && !this.resolve(user, b.identity_id, b.target).fail) {\n      if (held.path !== 'backend') return err(409, 'path_conflict');\n"]),
  m('k41', 'a send is keyed without the caller', R, ["    const key = `${user}/${b.client_attempt_id}`;\n    const held = this.attempts.get(key);\n    const d = digest(b);\n    if (held) {\n      if (held.path !== 'backend') return err(409, 'path_conflict');\n", "    const key = `x/${b.client_attempt_id}`;\n    const held = this.attempts.get(key);\n    const d = digest(b);\n    if (held) {\n      if (held.path !== 'backend') return err(409, 'path_conflict');\n"]),
  m('v9', 'a report accepts a packet hash that is not 16 hex digits', R, ["const HASH_IN = /^[0-9A-Fa-f]{16}$/;", "const HASH_IN = /^.+$/;"]),
  m('k16', 'a report is linked by its text alone', R, ["const seen = !wentOut ? undefined : 'packet_hash' in b ? unlinked.find((m) => m.packetHash === normaliseHash(b.packet_hash))", "const seen = !wentOut ? undefined : false ? unlinked.find((m) => m.packetHash === normaliseHash(b.packet_hash))"]),
  m('k17', 'a report with a packet hash is linked to a message with another hash when the text matches', R, ["unlinked.find((m) => m.packetHash === normaliseHash(b.packet_hash))", "unlinked.find((m) => m.packetHash === normaliseHash(b.packet_hash) || m.text === b.content.text)"]),
  m('k18', 'a linked report also adds a message', R, ["    else if (wentOut) { rec.messageId = this.addMessage(", "    if (wentOut) { rec.messageId = this.addMessage("]),
  m('k32', 'the time window of a report with no packet hash is not enforced', R, ["Math.abs(Date.parse(b.sent_at) - Date.parse(m.observedAt)) <= LINK_WINDOW_S * 1000", "true"]),
  m('k33', 'a report with no packet hash is linked to the newest unlinked message first', R, ["const unlinked = [...list].reverse().filter(", "const unlinked = [...list].filter("]),
  m('k34', 'a failed, timed-out or unknown report adds a message', R, ["const wentOut = b.status === 'transmitted' || b.status === 'acked';", "const wentOut = true;"]),
  m('k35', 'an unknown report is listed but a failed one is not', R, ["const wentOut = b.status === 'transmitted' || b.status === 'acked';", "const wentOut = b.status !== 'failed' && b.status !== 'timed_out';"]),
  m('k36', 'a timed-out report is listed', R, ["const wentOut = b.status === 'transmitted' || b.status === 'acked';", "const wentOut = b.status !== 'failed' && b.status !== 'unknown';"]),
  m('k37', 'a failed report is listed', R, ["const wentOut = b.status === 'transmitted' || b.status === 'acked';", "const wentOut = b.status !== 'timed_out' && b.status !== 'unknown';"]),
  m('k38', 'a conversation of another user can be read', R, ["const c = [...this.conversations.values()].find((x) => x.id === req.path?.conversation_id && x.user === user);", "const c = [...this.conversations.values()].find((x) => x.id === req.path?.conversation_id);"]),
  m('k39', 'a report is accepted without a session', R, ["    if (!user) return err(401, 'unauthenticated');", ""]),
  m('h1', 'a transmitted send nobody heard is not listed', R, ["    this.addMessage(this.conversations.get(rec.convKey), { direction: 'outbound', text: rec.text, sourcePath: 'backend', attemptId: rec.id, identity: rec.identity, packetHash: rec.packetHash, heard: this.takeAlreadyHeard(rec) ? { count: 1, first_heard_at: '2030-01-01T00:00:01Z' } : { count: 0, first_heard_at: null }, relay: this.relay ? rec.relay : undefined });\n", ""]),
  m('h11', 'every packet has the same hash', R, ["packetHash: normaliseHash(createHash('sha256').update(key).digest('hex').slice(0, 16))", "packetHash: normaliseHash(createHash('sha256').update('k').digest('hex').slice(0, 16))"]),
  m('h13', 'the history lists no packet hash and no delivery evidence', R, ["...(this.extensions && m.packetHash ? {", "...(false && m.packetHash ? {"]),
  m('h17', 'the history of a draft 11 Backend lists the new members', R, ["...(this.extensions && m.packetHash ? {", "...(m.packetHash ? {"]),
  m('d14', 'a report may carry a location', API, ["            kind: { type: string, enum: [text] }\n            text: { type: string, minLength: 1 }\n        scope_id: { $ref: '#/components/schemas/OpaqueId' }\n        packet_hash:", "            kind: { type: string, enum: [text, location] }\n            text: { type: string, minLength: 1 }\n        scope_id: { $ref: '#/components/schemas/OpaqueId' }\n        packet_hash:"]),
  m('d22', 'a scope need not say whether it is wider than the default', API, ["      required: [id, label, breadth, default, wider_than_default]", "      required: [id, label, breadth, default]"]),
  m('d23', 'a report may carry any string as its packet hash', API, ["          pattern: '^[0-9A-Fa-f]{16}$'", "          pattern: '^.+$'"]),
  m('h23', 'an observation never looks for a message that already holds its hash', R, ["      const byHash = list.find((m) => m.direction === 'outbound' && m.packetHash === hash);", "      const byHash = undefined;"]),
  m('h24', 'an observation is never linked to a report that carried no hash', R, ["      const hit = byHash ?? byWindow;", "      const hit = byHash;"]),
  m('h25', 'the window is not applied when an observation follows a report', R, ["        && Math.abs(Date.parse(m.sentAt) - Date.parse('2030-01-01T00:00:00Z')) <= LINK_WINDOW_S * 1000);", "        && true);"]),
  m('h26', 'the first observation of a packet already counts as an echo', R, ["        if (!hit.observed) { hit.observed = true; hit.observedAt = '2030-01-01T00:00:00Z'; }\n        else {", "        { hit.observed = true; hit.observedAt = '2030-01-01T00:00:00Z';"]),
  m('h27', 'an echo finds only the messages of Backend attempts', R, ["const msg = [...this.messages.values()].flat().find((m) => m.direction === 'outbound' && m.packetHash === hash);", "const msg = [...this.messages.values()].flat().find((m) => m.direction === 'outbound' && m.packetHash === hash && m.sourcePath === 'backend');"]),
  m('k23', 'an observed message is linked to a report for another conversation', R, ["    const conv = this.conversation(user, ident.name, b.target.kind, r.tname);\n    const list = this.messages.get(conv.key);", "    const conv = this.conversation(user, ident.name, b.target.kind, r.tname);\n    const list = [...this.messages.values()].flat();"]),
  m('h4', 'an echo merges into the first hashed message, not the one with its hash', R, ["const msg = [...this.messages.values()].flat().find((m) => m.direction === 'outbound' && m.packetHash === hash);", "const msg = [...this.messages.values()].flat().find((m) => m.direction === 'outbound' && m.packetHash);"]),
  m('h7', 'an acknowledgement counts as being heard', R, ["if (rec && rec.kind === 'contact') rec.acked = true;", "if (rec && rec.kind === 'contact') { rec.acked = true; this.messages.get(rec.convKey).find((m) => m.packetHash === rec.packetHash).heard.count += 1; }"]),
  m('h12', 'a channel send is acknowledged', R, ["if (rec && rec.kind === 'contact') rec.acked = true;", "if (rec) rec.acked = true;"]),
  m('h22', 'an observed message has delivery evidence of its own', R, ["observedAt: '2030-01-01T00:00:00Z', packetHash: hash });", "observedAt: '2030-01-01T00:00:00Z', packetHash: hash, heard: { count: 1, first_heard_at: null } });"]),
  m('p1', 'a message gets a new id when an observation is merged into it', R, ["        hit.packetHash = hash;\n", "        hit.packetHash = hash;\n        hit.message_id = this.mint('msg');\n"]),
  m('p2', 'a message gets a new id when a report is linked to it', R, ["if (seen) { seen.attempt_id = rec.id; rec.messageId = seen.message_id; }", "if (seen) { seen.attempt_id = rec.id; seen.message_id = this.mint('msg'); rec.messageId = seen.message_id; }"]),
  m('p3', 'the primary identity is the highest-id sendable identity', R, ["return this.identitiesOf(user).find((i) => this.authorization(i) === 'authorized') ?? null;", "return [...this.identitiesOf(user)].reverse().find((i) => this.authorization(i) === 'authorized') ?? null;"]),
  m('p4', 'the primary identity may be one that only receives', R, ["return this.identitiesOf(user).find((i) => this.authorization(i) === 'authorized') ?? null;", "return this.identitiesOf(user)[1] ?? null;"]),
  m('p5', 'a message carries the identity of its conversation, not of its sender', R, ["msg.identity = m.identity ?? conv.identity;", "msg.identity = conv.identity;"]),
  m('p6', 'conversations are listed oldest activity first', R, ["items.sort((a, b) => b.activity - a.activity);", "items.sort((a, b) => a.activity - b.activity);"]),
  m('p7', 'the world may put two sendable identities on one Companion', V, ["for (const [dev, names] of Object.entries(sendable)) if (names.length > 1) fail(", "for (const [dev, names] of Object.entries(sendable)) if (names.length > 99) fail("]),
  m('q1', 'a direct message is dispatched through a Companion that does not hold the contact', R, ["!this.holders(r.tname).includes(ident.device)) {\n      rec.pending = false;", "false) {\n      rec.pending = false;"]),
  m('q2', 'only the first Companion that holds a contact counts as a holder', R, ["return [c.held_by, ...(c.also_held_by ?? [])].filter(", "return [c.held_by].filter("]),
  m('q3', 'a send through a Companion that does not hold the contact is a 4xx', R, ["      return ok(201, this.attemptBody(rec));\n    }\n    // The relay path", "      return err(422, 'contact_not_held');\n    }\n    // The relay path"]),
  m('q4', 'a channel send needs a holder too', R, ["b.target.kind === 'contact' && !this.holders(r.tname).includes(ident.device)) {\n      rec.pending", "!this.holders(r.tname).includes(ident.device)) {\n      rec.pending"]),
  m('q5', 'any Companion of the world counts as a holder', R, ["return [c.held_by, ...(c.also_held_by ?? [])].filter(", "return Object.keys(this.world.devices).filter("]),
  m('q6', 'a failed attempt is transmitted as well', R, ["      rec.failed = `contact_not_held: ${this.world.contacts[r.tname].display_name}`;\n", "      rec.failed = `contact_not_held: ${this.world.contacts[r.tname].display_name}`;\n      this.radio.push({ key });\n"]),
  m('q7', 'a failed attempt is listed in the history', R, ["      rec.failed = `contact_not_held: ${this.world.contacts[r.tname].display_name}`;\n", "      rec.failed = `contact_not_held: ${this.world.contacts[r.tname].display_name}`;\n      rec.convKey = this.conversation(...rec.convArgs).key;\n      this.addMessage(this.conversations.get(rec.convKey), { direction: 'outbound', text: rec.text, sourcePath: 'backend', attemptId: rec.id, identity: rec.identity });\n"]),
  m('q8', 'a failed attempt does not say why', R, ["status_evidence: { accepted_at: '2030-01-01T00:00:00Z', source: 'device', ...(rec.failed ? { detail: rec.failed } : {}),", "status_evidence: { accepted_at: '2030-01-01T00:00:00Z', source: 'device', ...(false ? { detail: rec.failed } : {}),"]),
  m('q9', 'the options read ignores the target: a contact not held is offered', R, ["    if (auth === 'authorized' && target.kind === 'contact' && !this.holders(r.tname).includes(ident.device)) {", "    if (false) {"]),
  m('q10', 'the options leave the direct path open for a contact not held', R, ["      paths.direct = { state: 'not_permitted', device_id: paths.direct.device_id, reason: 'contact_not_held' };\n", ""]),
  m('q11', 'a contact is visible only through its first holder', R, ["this.holders(name).some((d) => u.devices.includes(d)))", "[this.world.contacts[name].held_by].some((d) => u.devices.includes(d)))"]),
  m('q12', 'a Companion whose inventory is unread still holds contacts', R, [".filter((d) => this.world.devices[d]?.inventory_read !== false); }", "; }"]),
  // the validator
  m('x1', 'the replay ignores the status', V, ["if (res.status !== e.status) {", "if (false) {"]),
  m('x2', 'the replay does not validate the body against its schema', V, ["      if (e.schema) {\n        const v", "      if (false) {\n        const v"]),
  m('x3', 'the replay ignores body pointers', V, ["for (const [p, want] of Object.entries(e.body ?? {})) if (!deep(", "for (const [p, want] of Object.entries(e.body ?? {})) if (false && !deep("]),
  m('x4', 'the replay ignores match counts', V, ["if (m.count !== undefined ? n !== m.count : n < m.at_least)", "if (false)"]),
  m('x5', 'the replay does not substitute captures inside capture selectors', V, ["const sel = subst(sel0, caps);", "const sel = sel0;"]),
  m('x6', 'the replay does not check the transmission invariant', V, ["for (const m of backend.invariantErrors())", "for (const m of [])"]),
  m('x7', 'the replay does not check duplicate messages', V, ["for (const m of backend.duplicateMessages())", "for (const m of [])"]),
  m('x8', 'a refusal code no case asserts goes unnoticed', V, ["for (const code of Object.keys(REFUSALS)) if (!codes.has(code)) fail(", "for (const code of Object.keys(REFUSALS)) if (false) fail("]),
  m('x9', 'an operation no case exercises goes unnoticed', V, ["if (!ops.has(op)) fail(", "if (false) fail("]),
  m('x10', 'a member no case asserts goes unnoticed', V, ["if (!members.has(m) && !members.has(`request:${m}`)) fail(", "if (false) fail("]),
  m('x11', 'a case that records a send but never reads the history is allowed', V, ["if (wrote && !c.steps.some(", "if (false && !c.steps.some("]),
  m('x12', 'a request that expects no status is allowed', V, ["if (s.request && !s.expect?.status) fail(", "if (false) fail("]),
  m('x13', 'too few cases are allowed', V, ["if (total < MIN_CASES) fail(", "if (false) fail("]),
  m('x14', 'a version the reference does not model is allowed', V, ["if (`mecon-reader-api/${String(doc.info.version).split('.')[0]}` !== CONTRACT_VERSION) fail(", "if (false) fail("]),
  m('x15', 'a case in an unknown world is allowed', V, ["if (!world) { fail(", "if (false) { fail("]),
  m('x16', 'a world with no identity of each authorization is allowed', V, ["for (const a of SEND_AUTHORIZATIONS) if (!JSON.stringify(", "for (const a of SEND_AUTHORIZATIONS) if (false && !JSON.stringify("]),
  m('x17', 'the minimum number of cases is 1', V, ["export const MIN_CASES = 15;", "export const MIN_CASES = 1;"]),
  m('x18', 'a group is left out of the replay', V, ["export const GROUPS = ['identities', 'budget', 'scope', 'paths', 'history', 'compat', 'relay'];", "export const GROUPS = ['identities', 'budget', 'scope', 'paths', 'compat', 'relay'];"]),
  m('x19', 'a match at least one is satisfied by none', V, ["n < m.at_least", "n < 0"]),
  m('x20', 'the history must hold the attempt: pointers are not compared deeply', V, ["const deep = (a, b) => JSON.stringify(a) === JSON.stringify(b);", "const deep = (a, b) => JSON.stringify(a) == JSON.stringify(b) || a === undefined || b === undefined;"]),
  // the published documents
  // the packet hash of a received packet (draft 26)
  m('ph1', 'the packet hash leaves the payload type byte out', R, ["const parts = [Uint8Array.of(payloadType)];", "const parts = [];"]),
  m('ph2', 'the packet hash of a TRACE packet leaves the path length out', R, ["if (payloadType === PAYLOAD_TYPE_TRACE) {\n    if (!Number.isInteger(pathLen)", "if (false) {\n    if (!Number.isInteger(pathLen)"]),
  m('ph3', 'the packet hash is written in lowercase', R, [".digest('hex').slice(0, 16).toUpperCase();\n}\n\n/** The bytes", ".digest('hex').slice(0, 16);\n}\n\n/** The bytes"]),
  m('ph4', 'the packet hash takes the path length of every packet type', R, ["if (payloadType === PAYLOAD_TYPE_TRACE) {\n    if (!Number.isInteger(pathLen)", "if (true) {\n    pathLen ??= 0;\n    if (!Number.isInteger(pathLen)"]),
  m('ph5', 'the packet hash keeps 7 bytes of the digest', R, [".digest('hex').slice(0, 16).toUpperCase();\n}\n\n/** The bytes", ".digest('hex').slice(0, 14).toUpperCase();\n}\n\n/** The bytes"]),
  m('ph6', 'the packet hash is taken from the last 8 bytes of the digest', R, [".digest('hex').slice(0, 16).toUpperCase();\n}\n\n/** The bytes", ".digest('hex').slice(-16).toUpperCase();\n}\n\n/** The bytes"]),
  m('ph7', 'the packet hash is taken over the payload type as two bytes', R, ["const parts = [Uint8Array.of(payloadType)];", "const parts = [Uint8Array.of(0, payloadType)];"]),
  m('ph8', 'the validator does not compare a vector with the reference', V, ["else if (got !== v.packet_hash) fail(", "else if (false) fail("]),
  m('ph9', 'the validator does not require a TRACE vector', V, ["if (!vec.vectors.some((v) => v.payload_type === 9)) fail(", "if (false) fail("]),
  m('ph10', 'a vector hash is accepted in lowercase', V, ["if (!/^[0-9A-F]{16}$/.test(v.packet_hash)) fail(", "if (!/^[0-9A-Fa-f]{16}$/.test(v.packet_hash)) fail("]),
  m('ph11', 'a case may name a hash that no vector has', V, ["if (h !== undefined && !seen.has(h)) fail(", "if (false) fail("]),
  m('d1', 'the document major version is not the one the cases name', API, ["  version: 1.0.0-", "  version: 2.0.0-"]),
  m('d2', 'the session no longer describes the extensions capability', API, ["            send_extensions:\n              allOf:", "            send_extensions_removed:\n              allOf:"]),
  m('d3', 'the new scope member of a send is required', API, ["required: [client_draft_id, client_attempt_id, identity_id, target, content]\n      additionalProperties: false", "required: [client_draft_id, client_attempt_id, identity_id, target, content, scope_id]\n      additionalProperties: false"]),
  m('d4', 'an identity must state whether it is primary', API, ["required: [id, display_name, public_key_prefix, device_id, can_send]", "required: [id, display_name, public_key_prefix, device_id, can_send, primary]"]),
  m('d5', 'a send body may carry any member', API, ["required: [client_draft_id, client_attempt_id, identity_id, target, content]\n      additionalProperties: false", "required: [client_draft_id, client_attempt_id, identity_id, target, content]"]),
  m('d6', 'a report may claim the Backend transmitted', API, ["          const: 0\n", "          minimum: 0\n"]),
  m('d7', 'the budget unit is any string', API, ["unit: { type: string, const: bytes }", "unit: { type: string }"]),
  m('d8', 'the budget encoding is any string', API, ["encoding: { type: string, const: utf-8 }", "encoding: { type: string }"]),
  m('d9', 'the over-budget refusal does not describe its budget', API, ["        budget: { $ref: '#/components/schemas/SendBudget' }\n        used_bytes", "        budget: {}\n        used_bytes"]),
  m('d10', 'a send no longer declares the 404 that hides an identity', API, ["        '404': { $ref: '#/components/responses/NotFound' }\n        '409': { $ref: '#/components/responses/Conflict' }\n        '422': { $ref: '#/components/responses/SendInvalid' }", "        '409': { $ref: '#/components/responses/Conflict' }\n        '422': { $ref: '#/components/responses/SendInvalid' }"]),
  m('d11', 'a send no longer declares the budget refusal body', API, ["        '422': { $ref: '#/components/responses/SendInvalid' }\n        '429'", "        '422': { $ref: '#/components/responses/Invalid' }\n        '429'"]),
  m('d12', 'a report may name the Backend as its path', API, ["        local_path: { type: string, enum: [ble, usb] }", "        local_path: { type: string, enum: [ble, usb, backend] }"]),
  m('d13', 'a local record may name the Backend as its path', API, ["        path: { type: string, enum: [ble, usb] }\n        identity_id", "        path: { type: string, enum: [ble, usb, backend] }\n        identity_id"]),
  m('d15', 'the send authorization of an identity allows another state', API, ["          enum: [authorized, receive_only, device_absent]\n          description: |\n            Chat extensions. `authorized`: the identity may send, and `can_send`", "          enum: [authorized, receive_only, device_absent, admin]\n          description: |\n            Chat extensions. `authorized`: the identity may send, and `can_send`"]),
  m('d16', 'the options operation is removed', API, ["      operationId: getSendOptions", "      operationId: getSendOptionsRemoved"]),
  m('d17', 'the report operation has another name than the cases use', API, ["  /local-send-reports:\n    post:\n      tags: [messaging]\n      operationId: reportLocalSend", "  /local-send-reports:\n    post:\n      tags: [messaging]\n      operationId: reportLocalSend2"]),
  m('d18', 'a budget may have no overhead', API, ["      required: [unit, encoding, max_bytes, native_payload_bytes, overhead]", "      required: [unit, encoding, max_bytes, native_payload_bytes]"]),
  m('d19', 'a budget may be zero bytes', API, ["        max_bytes: { type: integer, minimum: 1 }", "        max_bytes: { type: integer, minimum: 0 }"]),
  m('d20', 'the reader-core copy of the identity lacks the primary member', CORE, ["        primary:\n          type: boolean\n", "        primary_removed:\n          type: boolean\n"]),
  m('d21', 'the reader-core copy of a send request lacks the scope member', CORE, ["        scope_id:\n          allOf:\n            - $ref: '#/components/schemas/OpaqueId'\n          description: |\n            Chat extensions. The region scope the message is sent in,", "        scope_id_removed:\n          allOf:\n            - $ref: '#/components/schemas/OpaqueId'\n          description: |\n            Chat extensions. The region scope the message is sent in,"]),
  // the world and the cases
  m('w1', 'the world\'s label separator differs from the cases', WORLDS, ['"label_separator_bytes": 2,', '"label_separator_bytes": 3,']),
  m('w2', 'the world\'s native payload differs from the cases', WORLDS, ['"native_payload_bytes": 100,', '"native_payload_bytes": 101,']),
  m('w3', 'the world lists the narrow scope for channels', WORLDS, ['"targets": [\n            "contact"\n          ]', '"targets": [\n            "contact",\n            "channel"\n          ]']),
  m('c2', 'a case expects another sender label overhead', 'reader-api/v1/cases/budget.json', ['"/budget/overhead/sender_label_bytes": 11', '"/budget/overhead/sender_label_bytes": 12']),
  m('c1', 'a case expects the wrong byte count', 'reader-api/v1/cases/budget.json', ['"/used_bytes": 95, "/budget/max_bytes": 94', '"/used_bytes": 96, "/budget/max_bytes": 94']),

  // the relay path: who carries a send when the own Companion cannot
  m('r1', 'the relay is used even when the own Companion is online', R, ["if (!this.relay || this.online.get(ident.device)) return { kind: 'own' };", "if (!this.relay) return { kind: 'relay', origin: this.eligibleRelays(user)[0] };"]),
  m('r2', 'an offline Companion is sent through anyway, with no relay', R, ["if (!this.relay || this.online.get(ident.device)) return { kind: 'own' };", "if (!this.relay || true) return { kind: 'own' };"]),
  m('r3', 'a repeater of any fleet may carry a send', R, ["this.deviceFleet(n) === this.user(user).fleet && this.online.get(n))", "this.online.get(n))"]),
  m('r4', 'an offline repeater may carry a send', R, ["this.deviceFleet(n) === this.user(user).fleet && this.online.get(n))", "this.deviceFleet(n) === this.user(user).fleet)"]),
  m('r5', 'a Companion of the fleet may carry a send as a relay', R, ["this.world.devices[n].role === 'repeater' && this.deviceFleet(n)", "this.deviceFleet(n)"]),
  m('r6', 'a repeater of another fleet carries a send when none of the own fleet can', R, ["const origin = eligible.find((n) => !this.known.has(n)) ?? eligible[0];", "const origin = eligible.find((n) => !this.known.has(n)) ?? eligible[0] ?? Object.keys(this.world.devices).find((n) => this.world.devices[n].role === 'repeater' && this.online.get(n));"]),
  m('r7', 'a send with no eligible repeater stays queued instead of failing', R, ["rec.pending = false;\n      rec.failed = `no_eligible_relay: ${ident.display_name}`;", "rec.pending = true;"]),
  m('r8', 'a send with no eligible repeater fails with another code', R, ["`no_eligible_relay: ${ident.display_name}`", "`no_relay: ${ident.display_name}`"]),
  m('r9', 'a send with no eligible repeater fails without the identity\'s name', R, ["`no_eligible_relay: ${ident.display_name}`", "'no_eligible_relay'"]),
  m('r10', 'a send with no eligible repeater is a 4xx', R, ["rec.failed = `no_eligible_relay: ${ident.display_name}`;\n      return ok(201, this.attemptBody(rec));", "rec.failed = `no_eligible_relay: ${ident.display_name}`;\n      this.attempts.delete(key); this.byId.delete(rec.id);\n      return err(422, 'no_eligible_relay');"]),
  m('r11', 'an attempt that failed for want of a repeater is sent when one comes back', R, ["this.online.set(args.device, args.value === 'online');", "this.online.set(args.device, args.value === 'online');\n      for (const rec of this.byId.values()) if (typeof rec.failed === 'string' && rec.failed.startsWith('no_eligible_relay')) { rec.failed = undefined; rec.relay = args.device; this.transmit(rec); }"]),
  m('r12', 'an attempt dispatched through a relay goes through the own Companion once it is back online', R, ["via: rec.relay, fleet:", "via: this.route(rec.convArgs[0], this.world.identities[rec.identity]).kind === 'own' ? null : rec.relay, fleet:"]),
  m('r13', 'only the primary identity may be relayed', R, ["if (!this.relay || this.online.get(ident.device)) return { kind: 'own' };", "if (!this.relay || this.online.get(ident.device) || this.primaryOf(user)?.name !== ident.name) return { kind: 'own' };"]),
  m('r14', 'the relay looks at the first Companion of the world, not the sending identity\'s', R, ["if (!this.relay || this.online.get(ident.device)) return { kind: 'own' };", "if (!this.relay || this.online.get('alice_companion')) return { kind: 'own' };"]),
  m('r15', 'a contact that the Companion does not hold is relayed anyway', R, ["if (this.extensions && b.target.kind === 'contact' && !this.holders(r.tname).includes(ident.device)) {", "if (this.extensions && b.target.kind === 'contact' && !this.holders(r.tname).includes(ident.device) && this.route(user, ident).kind === 'own') {"]),
  m('r16', 'the reachability action ignores its value', R, ["this.online.set(args.device, args.value === 'online');", "this.online.set(args.device, true);"]),
  // the options of the relay path
  m('r17', 'the options give the wrong reason when the own Companion is online', R, ["route.kind === 'own' ? { state: 'unavailable', reason: 'own_companion_available' }", "route.kind === 'own' ? { state: 'unavailable', reason: 'no_eligible_relay' }"]),
  m('r18', 'the options offer a relay when no repeater is eligible', R, ["route.kind === 'relay' ? { state: 'available', reason: this.known.has(route.origin) ? 'duty_cycle_hold' : null } : { state: 'unavailable', reason: 'no_eligible_relay' };", "{ state: 'available', reason: null };"]),
  m('r19', 'the Backend path stays available when no repeater can carry the send', R, ["if (route.kind === 'none' && !refused) paths.backend = { state: 'unavailable', reason: 'no_eligible_relay' };", ""]),
  m('r20', 'the Backend path is unavailable as soon as the relay would carry it', R, ["if (route.kind === 'none' && !refused) paths.backend", "if (route.kind !== 'own' && !refused) paths.backend"]),
  m('r21', 'the options offer a relay to an identity that may not send', R, ["paths.relay = refused ? { state: 'unavailable', reason: refused }", "paths.relay = false ? { state: 'unavailable', reason: refused }"]),
  m('r22', 'the options name no relay member', R, ["      paths.relay = refused ?", "      paths.relay_removed = refused ?"]),
  m('r23', 'the options of a relayed identity carry a smaller budget', R, ["budget: budgetFor(this.world, ident, target.kind, chosen) });", "budget: this.online.get(ident.device) ? budgetFor(this.world, ident, target.kind, chosen) : { ...budgetFor(this.world, ident, target.kind, chosen), max_bytes: budgetFor(this.world, ident, target.kind, chosen).max_bytes - 2 } });"]),
  m('r24', 'a relayed text is not measured against the budget', R, ["if (used > budget.max_bytes) return err(422, 'over_budget', { budget, used_bytes: used });", "if (used > budget.max_bytes && this.online.get(ident.device)) return err(422, 'over_budget', { budget, used_bytes: used });"]),
  // the origin the attempt and the history name
  m('r25', 'an attempt names no relay origin', R, ["...(this.relay ? { relay_origin: rec.relay ? this.originBody(rec.relay) : null } : {}) },", "},"]),
  m('r26', 'an attempt names another fleet\'s repeater as its origin', R, ["relay_origin: rec.relay ? this.originBody(rec.relay) : null } : {}) },", "relay_origin: rec.relay ? this.originBody('south_repeater') : null } : {}) },"]),
  m('r27', 'an attempt the own Companion sent has no relay_origin member', R, ["...(this.relay ? { relay_origin: rec.relay ? this.originBody(rec.relay) : null } : {}) },", "...(this.relay && rec.relay ? { relay_origin: this.originBody(rec.relay) } : {}) },"]),
  m('r28', 'a relayed message in the history names no origin', R, ["...(this.relay && m.relay !== undefined ?", "...(false && m.relay !== undefined ?"]),
  m('r29', 'a relayed message in the history has a null origin', R, ["relay_origin: m.relay ? this.originBody(m.relay) : null }", "relay_origin: null }"]),
  m('r30', 'a message the own Companion sent has no relay_origin member', R, ["relay: this.relay ? rec.relay : undefined });", "relay: this.relay ? (rec.relay ?? undefined) : undefined });"]),
  m('r31', 'a message names the origin of the first transmission whichever sent it', R, ["relay: this.relay ? rec.relay : undefined });", "relay: this.relay ? 'north_repeater' : undefined });"]),
  m('r32', 'the origin id is not the same from one answer to the next', R, ["originBody(name) { return { id: this.idOf(name, 'dev'),", "originBody(name) { return { id: this.mint('dev'),"]),
  m('r33', 'a Backend without the relay path still lists a relay member', R, ["this.relay = extensions && relay;", "this.relay = extensions;"]),
  // the duty-cycle hold
  m('r34', 'a repeater that refuses for want of time still has the attempt transmitted', R, ["if (rec.relay && this.exhausted.has(rec.relay)) { rec.held = true; this.known.add(rec.relay); return; }", "if (false) { rec.held = true; return; }"]),
  m('r35', 'a held attempt is reported queued', R, ["rec.held ? 'duty_held' :", "rec.held ? 'queued' :"]),
  m('r36', 'a held attempt gives another reason', R, ["detail: `duty_cycle_hold: ${this.world.devices[rec.relay].label}` }", "detail: `duty_hold: ${this.world.devices[rec.relay].label}` }"]),
  m('r37', 'a held attempt is never transmitted when the repeater has time', R, ["      rec.held = false;\n      if (this.switches.transmission === 'on') this.transmit(rec);\n    }", "      rec.held = false;\n    }"]),
  m('r38', 'transmitting what is pending also transmits what is held', R, ["if (rec.pending && !rec.held) this.tryTransmit(rec); return; }", "if (rec.pending) this.tryTransmit(rec); return; }"]),
  m('r39', 'a repeater with time again transmits every attempt it ever relayed once more', R, ["      if (!rec.held) continue;\n      if (this.deviceFleet", "      if (!rec.relay) continue;\n      if (this.deviceFleet"]),
  m('r40', 'a held attempt is already in the history', R, ["rec.held = true; this.known.add(rec.relay); return; }", "rec.held = true; this.known.add(rec.relay); this.addMessage(this.conversation(...rec.convArgs), { direction: 'outbound', text: rec.text, sourcePath: 'backend', attemptId: rec.id, identity: rec.identity }); return; }"]),
  m('r41', 'any repeater without duty-cycle time holds an attempt through another', R, ["if (rec.relay && this.exhausted.has(rec.relay)) {", "if (rec.relay && this.exhausted.size > 0) {"]),
  m('r42', 'the duty-cycle action holds a repeater whatever its value', R, ["if (args.value === 'exhausted') { this.exhausted.add(args.device); return; }", "if (args.value !== 'zzz') { this.exhausted.add(args.device); return; }"]),
  // the invariants
  m('r43', 'the invariant does not check the fleet of a relay', R, ["|| this.deviceFleet(t.via) !== t.fleet)", ")"]),
  m('r44', 'the invariant does not check that a relay is a repeater', R, ["if (t.via && (this.world.devices[t.via].role !== 'repeater' ||", "if (t.via && (false ||"]),
  m('r45', 'the invariant does not check an offline own Companion', R, ["if (!t.via && this.relay && this.attempts.get(t.key)?.ownUp === false)", "if (false && this.attempts.get(t.key)?.ownUp === false)"]),
  m('r46', 'the route of an attempt is recorded as the own Companion always', R, ["rec.ownUp = route.kind === 'own';", "rec.ownUp = true;"]),
  // the document, the shared copy, the validator and the world
  m('r47', 'a relay origin may carry more than an id and a label', API, ["      required: [id, label]\n      additionalProperties: false", "      required: [id, label]"]),
  m('r48', 'the relay reasons lack the own Companion', API, ["own_companion_available, no_eligible_relay, duty_cycle_hold, null] }", "no_eligible_relay, duty_cycle_hold, null] }"]),
  m('r49', 'the Backend path reasons lack no_eligible_relay', API, ["enum: [sending_disabled, identity_receive_only, identity_device_absent, contact_not_held, no_eligible_relay, null] }", "enum: [sending_disabled, identity_receive_only, identity_device_absent, contact_not_held, null] }"]),
  m('r50', 'the relay path becomes a required member of the options', API, ["          required: [backend, direct]\n          additionalProperties: false\n          description: |\n            `backend`: whether `POST /send-attempts`", "          required: [backend, direct, relay]\n          additionalProperties: false\n          description: |\n            `backend`: whether `POST /send-attempts`"]),
  m('r51', 'the relay origin becomes a required member of the status evidence', API, ["          required: [accepted_at, source]\n          description: What the Backend has actually seen.", "          required: [accepted_at, source, relay_origin]\n          description: What the Backend has actually seen."]),
  m('r52', 'the attempt\'s path may be a relay', API, ["        path: { type: string, const: backend }", "        path: { type: string, enum: [backend, relay] }"]),
  m('r53', 'the options document names no relay member', API, ["            relay:\n              type: object\n              required: [state, reason]", "            relay_removed:\n              type: object\n              required: [state, reason]"]),
  m('r54', 'the reader-core copy of a message lacks the relay origin', CORE, ["        relay_origin:\n          description: |\n            Chat extensions. Present on an outbound message", "        relay_origin_removed:\n          description: |\n            Chat extensions. Present on an outbound message"]),
  m('r55', 'the reader-core copy of the relay origin differs', CORE, ["        label: { type: string }\n\n    SendAttempt:", "        label: { type: [string, 'null'] }\n\n    SendAttempt:"]),
  m('r56', 'the relay origin is not a shared schema of the core', 'validate-reader-core.mjs', ["'SendStatus', 'RelayOrigin', 'SendAttempt',", "'SendStatus', 'SendAttempt',"]),
  m('r57', 'the relay cases are not part of the replay', V, ["'compat', 'relay'];", "'compat'];"]),
  m('r58', 'the validator does not require the relay reasons to be asserted', V, ["for (const reason of RELAY_REASONS) if (!values.has(reason))", "for (const reason of []) if (!values.has(reason))"]),
  m('r59', 'the validator does not require a held attempt to be asserted', V, ["if (!values.has('duty_held'))", "if (false)"]),
  m('r60', 'the validator does not require the relay actions to be used', V, ["for (const a of ['set-reachability', 'set-duty-cycle', 'set-owner', 'expire-held', 'set-already-heard']) if (!actions.has(a))", "for (const a of []) if (!actions.has(a))"]),
  m('r61', 'the validator does not require the relay members to be asserted', V, ["'relay_origin', 'relay', 'expires_at']) {", "]) {"]),
  m('r62', 'the world makes the south repeater a repeater of the north fleet', WORLDS, ['"label": "South repeater (synthetic)",\n          "reachable": true,\n          "fleet": "south"', '"label": "South repeater (synthetic)",\n          "reachable": true,\n          "fleet": "north"']),
  m('r63', 'the world has the usual north repeater offline', WORLDS, ['"label": "North repeater (synthetic)",\n          "reachable": true', '"label": "North repeater (synthetic)",\n          "reachable": false']),
  m('r64', 'the world has the spare north repeater online', WORLDS, ['"label": "North spare repeater (synthetic)",\n          "reachable": false', '"label": "North spare repeater (synthetic)",\n          "reachable": true']),
  m('r65', 'a case expects another budget for a relayed packet', 'reader-api/v1/cases/relay.json', ['"/budget/max_bytes":94,"/budget/overhead/framing_bytes":4', '"/budget/max_bytes":95,"/budget/overhead/framing_bytes":4']),

  // held attempts: release, loss, eligibility, preference, lifetime
  m('r66', 'a held attempt is released although its repeater is offline', R, ["if (!this.online.get(rec.relay) || this.exhausted.has(rec.relay)) continue;", "if (this.exhausted.has(rec.relay)) continue;"]),
  m('r67', 'a held attempt is released although its repeater has no time', R, ["if (!this.online.get(rec.relay) || this.exhausted.has(rec.relay)) continue;", "if (!this.online.get(rec.relay)) continue;"]),
  m('r68', 'a held attempt is not released when its repeater comes back online', R, ["      this.online.set(args.device, args.value === 'online');\n      this.releaseHeld();", "      this.online.set(args.device, args.value === 'online');"]),
  m('r69', 'a repeater going offline fails its held attempts at once', R, ["      this.online.set(args.device, args.value === 'online');\n      this.releaseHeld();", "      this.online.set(args.device, args.value === 'online');\n      if (args.value === 'offline') for (const rec of this.byId.values()) if (rec.held && rec.relay === args.device) this.lose(rec);\n      this.releaseHeld();"]),
  m('r70', 'a held attempt whose lifetime ends stays held', R, ["if (name === 'expire-held') { for (const rec of this.byId.values()) if (rec.held) this.lose(rec); return; }", "if (name === 'expire-held') { return; }"]),
  m('r71', 'a held attempt whose lifetime ends is failed with another reason', R, ["`relay_lost: ${this.world.devices[rec.relay].label}`", "`relay_gone: ${this.world.devices[rec.relay].label}`"]),
  m('r72', 'a held attempt whose lifetime ends is sent through another repeater', R, ["lose(rec) { this.fail(rec, `relay_lost: ${this.world.devices[rec.relay].label}`); }", "lose(rec) { const o = this.eligibleRelays(rec.convArgs[0])[0]; if (o) { rec.relay = o; rec.held = false; this.transmit(rec); } else this.fail(rec, `relay_lost: ${this.world.devices[rec.relay].label}`); }"]),
  m('r73', 'a lost attempt keeps its lifetime', R, ["if (this.relay && rec.held) out.expires_at", "if (this.relay && (rec.held || rec.failed)) out.expires_at"]),
  m('r74', 'a held attempt names no lifetime', R, ["if (this.relay && rec.held) out.expires_at = '2030-01-01T01:00:00Z';", ""]),
  m('r75', 'a transmitted attempt keeps its lifetime', R, ["if (this.relay && rec.held) out.expires_at", "if (this.relay && rec.relay) out.expires_at"]),
  m('r76', 'a repeater that is no longer owned still transmits a held attempt', R, ["if (this.deviceFleet(rec.relay) !== this.user(rec.convArgs[0]).fleet) { this.fail(", "if (false) { this.fail("]),
  m('r77', 'a repeater that is no longer owned fails with another reason', R, ["`relay_no_longer_eligible: ${this.world.devices[rec.relay].label}`", "`relay_lost: ${this.world.devices[rec.relay].label}`"]),
  m('r78', 'the ownership action does nothing', R, ["this.moved.set(args.device, args.fleet === 'shared' ? null : args.fleet);", ""]),
  m('r79', 'a shared repeater counts as owned by the fleet it is shared with', R, ["    return d.fleet ?? Object.values", "    if (d.shared_with?.length) return d.shared_with[0];\n    return d.fleet ?? Object.values"]),
  m('r80', 'the repeater with no time is preferred', R, ["eligible.find((n) => !this.known.has(n)) ?? eligible[0]", "eligible.find((n) => this.known.has(n)) ?? eligible[0]"]),
  m('r81', 'the first repeater is taken whether or not it has time', R, ["eligible.find((n) => !this.known.has(n)) ?? eligible[0]", "eligible[0]"]),
  m('r82', 'a refusal for want of time is not remembered', R, ["this.known.add(rec.relay); return; }\n    this.transmit(rec);", "return; }\n    this.transmit(rec);"]),
  m('r83', 'a repeater that has time again is still reported out of it', R, ["      this.exhausted.delete(args.device);\n      this.known.delete(args.device);", "      this.exhausted.delete(args.device);"]),
  m('r84', 'a repeater that restarts is taken to have time', R, ["      this.online.set(args.device, args.value === 'online');\n      this.releaseHeld();", "      this.online.set(args.device, args.value === 'online');\n      if (args.value === 'online') this.known.delete(args.device);\n      this.releaseHeld();"]),
  m('r85', 'the options call a repeater with no time plain available', R, ["reason: this.known.has(route.origin) ? 'duty_cycle_hold' : null }", "reason: null }"]),
  m('r86', 'the options for a repeater with time carry the hold reason', R, ["reason: this.known.has(route.origin) ? 'duty_cycle_hold' : null }", "reason: 'duty_cycle_hold' }"]),
  m('r87', 'the options make the Backend path unavailable when the repeater has no time', R, ["if (route.kind === 'none' && !refused) paths.backend", "if ((route.kind === 'none' || this.known.has(route.origin)) && !refused) paths.backend"]),
  m('r88', 'an "already heard" answer fails the attempt', R, ["transmit(rec) {\n    rec.pending = false;", "transmit(rec) {\n    if (rec.relay && this.heardOnAir.has(rec.relay)) { this.heardOnAir.delete(rec.relay); return this.fail(rec, 'already_heard'); }\n    rec.pending = false;"]),
  m('r89', 'an "already heard" answer adds a second message', R, ["takeAlreadyHeard(rec) { return !!rec.relay && this.heardOnAir.delete(rec.relay); }", "takeAlreadyHeard(rec) { if (rec.relay && this.heardOnAir.delete(rec.relay)) this.addMessage(this.conversations.get(rec.convKey), { direction: 'outbound', text: rec.text, sourcePath: 'backend', attemptId: null, identity: rec.identity }); return false; }"]),
  m('r90', 'an "already heard" answer does not count the hearing', R, ["takeAlreadyHeard(rec) { return !!rec.relay && this.heardOnAir.delete(rec.relay); }", "takeAlreadyHeard(rec) { this.heardOnAir.delete(rec.relay); return false; }"]),
  m('r91', 'an "already heard" answer applies to every later send too', R, ["takeAlreadyHeard(rec) { return !!rec.relay && this.heardOnAir.delete(rec.relay); }", "takeAlreadyHeard(rec) { return !!rec.relay && this.heardOnAir.has(rec.relay); }"]),
  m('r92', 'the world shares the repeater into the north fleet as owned by it', WORLDS, ['"label": "Shared repeater (synthetic)",\n          "reachable": false,\n          "fleet": "south"', '"label": "Shared repeater (synthetic)",\n          "reachable": false,\n          "fleet": "north"']),
  m('r93', 'the shared repeater starts online', WORLDS, ['"label": "Shared repeater (synthetic)",\n          "reachable": false', '"label": "Shared repeater (synthetic)",\n          "reachable": true']),
  m('r94', 'the lifetime is not a member of the attempt document', API, ["        expires_at:\n          allOf:\n            - $ref: '#/components/schemas/Timestamp'\n          description: |\n            Chat extensions, on a Backend that serves the relay path.", "        expires_at_removed:\n          allOf:\n            - $ref: '#/components/schemas/Timestamp'\n          description: |\n            Chat extensions, on a Backend that serves the relay path."]),
  m('r95', 'the reader-core copy of the attempt lacks the lifetime', CORE, ["        expires_at:\n          allOf:\n            - $ref: '#/components/schemas/Timestamp'\n          description: |\n            Chat extensions, on a Backend", "        expires_at_removed:\n          allOf:\n            - $ref: '#/components/schemas/Timestamp'\n          description: |\n            Chat extensions, on a Backend"]),
  m('r96', 'the validator does not read a member a case only captures', V, ["for (const sel of Object.values(s.capture ?? {})) for (const seg of (typeof sel === 'object' ? sel.field : sel).split('/')) members.add(seg);", "for (const sel of Object.values(s.capture ?? {})) if (typeof sel === 'object') for (const seg of sel.field.split('/')) members.add(seg);"]),
  m('r97', 'the validator does not require the held failure details to be asserted', V, ["for (const code of ['relay_lost', 'relay_no_longer_eligible', 'duty_cycle_hold']) if", "for (const code of []) if"]),
  // reports (Reader API draft 27): the request schema's rules and the operation's declared answers, which the cases of
  // reports.json check statically, and the reader-core copies of its schemas
  m('rp1', 'a report reason may not be illegal', API, ["enum: [spam, abuse, harassment, illegal, other]", "enum: [spam, abuse, harassment, other]"]),
  m('rp2', 'a report reason may be any of one more', API, ["enum: [spam, abuse, harassment, illegal, other]", "enum: [spam, abuse, harassment, illegal, other, boring]"]),
  m('rp3', 'a report note may be one character over', API, ["          maxLength: 1000\n          description: Optional plain text", "          maxLength: 1001\n          description: Optional plain text"]),
  m('rp4', 'a report note may not be 1000 characters', API, ["          maxLength: 1000\n          description: Optional plain text", "          maxLength: 999\n          description: Optional plain text"]),
  m('rp5', 'a message report needs no message id', API, ["          required: [message_id]\n          not: { required: [contact_id] }", "          not: { required: [contact_id] }"]),
  m('rp6', 'a message report may also name a contact', API, ["          required: [message_id]\n          not: { required: [contact_id] }", "          required: [message_id]"]),
  m('rp7', 'a contact report needs no contact id', API, ["          required: [contact_id]\n          not: { required: [message_id] }", "          not: { required: [message_id] }"]),
  m('rp8', 'a contact report may also name a message', API, ["          required: [contact_id]\n          not: { required: [message_id] }", "          required: [contact_id]"]),
  m('rp9', 'a report request may carry any member', API, ["      required: [target, conversation_id, reason]\n      additionalProperties: false", "      required: [target, conversation_id, reason]\n      additionalProperties: true"]),
  m('rp10', 'a report request needs no conversation', API, ["      required: [target, conversation_id, reason]\n", "      required: [target, reason]\n"]),
  m('rp11', 'a report no longer declares the 404 that hides what the caller cannot read', API, ["        '404':\n          description: The capability is not available, or the conversation, message or contact", "        '404x':\n          description: The capability is not available, or the conversation, message or contact"]),
  m('rp12', 'a repeated report no longer declares its 200', API, ["        '200':\n          description: The caller's existing report of this target, as first made", "        '200x':\n          description: The caller's existing report of this target, as first made"]),
  m('rp13', 'a report request may omit its reason', API, ["      required: [target, conversation_id, reason]\n      additionalProperties: false", "      required: [target, conversation_id]\n      additionalProperties: false"]),
  m('rp14', 'the reader-core copy of a report lacks its time', CORE, ["      required: [report_id, target, conversation_id, reason, created_at]", "      required: [report_id, target, conversation_id, reason]"]),
  m('rp15', 'the reader-core copy of the report reasons has another list', CORE, ["enum: [spam, abuse, harassment, illegal, other]", "enum: [spam, abuse, harassment, illegal]"]),
  m('rp16', 'the report is not a shared schema of the core', 'validate-reader-core.mjs', ["'ReportReason', 'ReportRequest', 'Report'];", "'ReportReason', 'ReportRequest'];"]),
];

// On a pull request (MUTATION_BASE set) only the mutants on changed lines run; otherwise every mutant does.
const SELECTED = selectChanged(MUTANTS, {
  fileOf: (m) => repoPath(m.file, ROOT),
  patternsOf: (m) => m.edits.map(([from]) => from),
  always: ['scripts/mutation-reader-chat-send.mjs', 'reader-chat-send-check.test.mjs', 'validate-reader-core.mjs'].map((p) => repoPath(p, ROOT)),
});
if (SELECTED.length === 0) { console.log('no mutants in the changed code; nothing to run'); process.exit(0); }

const WORKERS = Number(process.env.MUTATION_WORKERS ?? 4);

/** Runs the test file in a directory; returns the names of the tests that failed. */
const runTests = makeTestRunner('reader-chat-send-check.test.mjs');

// Each worker owns a copy of the contracts directory, so the real files are never edited and a killed run leaves nothing behind.
const copies = Array.from({ length: WORKERS }, (_, k) => {
  const dir = mkdtempSync(join(tmpdir(), `mut-rcs-${k}-`));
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
