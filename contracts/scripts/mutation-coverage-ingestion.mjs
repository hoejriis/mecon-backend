#!/usr/bin/env node
/**
 * Mutation check for the coverage ingestion contract checks: the reference model (coverage-ingestion-reference.mjs) and the
 * validator (validate-coverage-ingestion.mjs). A reference that no case catches when broken proves nothing, so each rule of
 * the reference and each check of the validator is broken once.
 * Run from contracts/:   node scripts/mutation-coverage-ingestion.mjs
 *
 * It runs the unmutated tests first as a control and aborts if they fail. Each mutant then breaks one rule in the source
 * (the pattern must occur exactly once) and runs `node --test coverage-ingestion-check.test.mjs`. A mutant counts as killed
 * only when the run names at least one failing test; a crash, a syntax error or a timeout is "inconclusive", never a kill.
 * Each file is compared with its backup and restored in a `finally`. Any survivor, inconclusive mutant or failing control
 * makes the exit code non-zero.
 *
 * Not mutated, because it cannot be reached: a native item that names its own source. The unknown-field rule refuses it
 * before the source is set, so the two rules guard each other and only the first is observable.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoPath, selectChanged } from './lib/select-changed.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const R = 'coverage-ingestion-reference.mjs';
const V = 'validate-coverage-ingestion.mjs';

/** @type {Array<{id:string, description:string, file:string, edits:Array<[string,string]>}>} */
const MUTANTS = [
  // bounds and shape
  { id: 'b1', description: 'a native batch over 200 is accepted', file: R, edits: [["    if (body.observations.length > bound.native_max_batch) return err(413, 'batch_too_large');\n", ""]] },
  { id: 'b2', description: 'a native batch bound is one too high', file: R, edits: [["body.observations.length > bound.native_max_batch", "body.observations.length > bound.native_max_batch + 1"]] },
  { id: 'b3', description: 'a compatibility batch bound is one too low', file: R, edits: [["body.data.length > bound.adapter_max_batch", "body.data.length >= bound.adapter_max_batch"]] },
  { id: 'b4', description: 'a compatibility batch over 50 is accepted', file: R, edits: [["    if (body.data.length > bound.adapter_max_batch) return err(413, 'batch_too_large');\n", ""]] },
  { id: 'b5', description: 'a native body over the byte bound is accepted', file: R, edits: [["if (bytes > bound.max_body_bytes) return err(413, 'payload_too_large');\n    if (!body || typeof body !== 'object' || !Array.isArray(body.observations))", "if (!body || typeof body !== 'object' || !Array.isArray(body.observations))"]] },
  { id: 'b6', description: 'a compatibility body over the byte bound is accepted', file: R, edits: [["if (bytes > bound.max_body_bytes) return err(413, 'payload_too_large');\n    if (!body || typeof body !== 'object' || !Array.isArray(body.data))", "if (!body || typeof body !== 'object' || !Array.isArray(body.data))"]] },
  { id: 'b7', description: 'the byte bound is one too low', file: R, edits: [["max_body_bytes: 262144", "max_body_bytes: 262143"]] },
  { id: 'b8', description: 'an empty native batch is accepted', file: R, edits: [["    if (body.observations.length === 0) return err(400, 'empty_batch');\n", ""]] },
  { id: 'b9', description: 'an empty compatibility batch is accepted', file: R, edits: [["    if (body.data.length === 0) return err(400, 'empty_batch');\n", ""]] },
  { id: 'b10', description: 'the native shape is read from the compatibility body', file: R, edits: [["!Array.isArray(body.data)) return err(400, 'bad_request');", "!Array.isArray(body.data ?? body.observations)) return err(400, 'bad_request');"]] },
  // credentials, consent, isolation
  { id: 'c1', description: 'a revoked credential is accepted', file: R, edits: [["    if (c.revoked) return err(401, 'credential_revoked');\n", ""]] },
  { id: 'c2', description: 'a credential of the wrong kind is accepted', file: R, edits: [["    if (c.kind !== kind) return err(403, 'wrong_credential_kind');\n", ""]] },
  { id: 'c3', description: 'another Deployment\'s credential is known', file: R, edits: [["if (!c || c.deployment_id !== this.dep.id) return err(401, 'unauthenticated');", "if (!c) return err(401, 'unauthenticated');"]] },
  { id: 'c4', description: 'withdrawn consent is accepted', file: R, edits: [["    if (s.consent_record?.withdrawn_at !== undefined) return err(403, 'consent_withdrawn');\n", ""]] },
  { id: 'c5', description: 'a source with no consent is accepted', file: R, edits: [["    if (!s.consent_record) return err(403, 'consent_required');\n", ""]] },
  { id: 'c6', description: 'a retired source\'s credential is accepted', file: R, edits: [["if (!s || s.retired) return err(401, 'credential_revoked');", "if (!s) return err(401, 'credential_revoked');"]] },
  { id: 'c8', description: 'a compatibility item names its own source', file: R, edits: [["const ctx = { sourceId: auth.source.source_id,", "const ctx = { sourceId: body.data[0]?.source_id ?? auth.source.source_id,"]] },
  // durability and pressure
  { id: 'd1', description: 'a native upload is answered while storage is down', file: R, edits: [["    if (!this.storageUp) return err(503, 'storage_unavailable', true, { retry_after_s: 5 });\n    const ctx = { now: this.now, params: bound };", "    const ctx = { now: this.now, params: bound };"]] },
  { id: 'd2', description: 'a compatibility upload is answered while storage is down', file: R, edits: [["    if (!this.storageUp) return err(503, 'storage_unavailable', true, { retry_after_s: 5 });\n    const ctx = { sourceId:", "    const ctx = { sourceId:"]] },
  { id: 'd3', description: 'storage unavailable is not retryable', file: R, edits: [["return err(503, 'storage_unavailable', true, { retry_after_s: 5 });\n    const ctx = { now", "return err(503, 'storage_unavailable', false, { retry_after_s: 5 });\n    const ctx = { now"]] },
  { id: 'd4', description: 'the answer says the batch is not durable', file: R, edits: [["body: { durable: true, accepted", "body: { durable: false, accepted"]] },
  { id: 'd5', description: 'overload is not refused on the native route', file: R, edits: [["bound.native_max_batch) return err(413, 'batch_too_large');\n    if (this.dep.overloaded) return err(429, 'rate_limited', true, { retry_after_s: 30 });", "bound.native_max_batch) return err(413, 'batch_too_large');"]] },
  { id: 'd6', description: 'overload is not refused on the compatibility route', file: R, edits: [["bound.adapter_max_batch) return err(413, 'batch_too_large');\n    if (this.dep.overloaded) return err(429, 'rate_limited', true, { retry_after_s: 30 });", "bound.adapter_max_batch) return err(413, 'batch_too_large');"]] },
  { id: 'd7', description: 'a refused request names no wait', file: R, edits: [["return err(429, 'rate_limited', true, { retry_after_s: 30 });\n    if (!this.storageUp) return err(503, 'storage_unavailable', true, { retry_after_s: 5 });\n    const ctx = { now", "return err(429, 'rate_limited', true);\n    if (!this.storageUp) return err(503, 'storage_unavailable', true, { retry_after_s: 5 });\n    const ctx = { now"]] },
  { id: 'd8', description: 'one rejected item rejects the whole batch', file: R, edits: [["  commit(prepared, route) {\n", "  commit(prepared, route) {\n    if (prepared.some((p) => p.rejected)) return err(400, 'bad_request');\n"]] },
  // storage rules
  { id: 's1', description: 'a stored identifier is stored again', file: R, edits: [["    const have = this.records.get(rec.observation_id);\n    if (have) {", "    const have = this.records.get(rec.observation_id);\n    if (false) {"]] },
  { id: 's2', description: 'a tombstoned record is stored again', file: R, edits: [["    if (this.tombstones.has(rec.observation_id)) return 'tombstoned';\n", ""]] },
  { id: 's3', description: 'a record of a retired source is stored', file: R, edits: [["    if (this.retired.has(rec.source_id)) return 'source_retired';\n", ""]] },
  { id: 's4', description: 'a record past retention is stored', file: R, edits: [["    if (rec.captured_at < this.retentionCutoff()) return 'expired';\n", ""]] },
  { id: 's5', description: 'a record past retention stays eligible', file: R, edits: [["&& rec.captured_at >= this.retentionCutoff();", ";"]] },
  { id: 's6', description: 'the larger digest wins a conflict', file: R, edits: [["if (b < a) { this.records.set", "if (b > a) { this.records.set"]] },
  { id: 's7', description: 'a tombstone is not remembered', file: R, edits: [["    this.tombstones.set(id, this.now);\n    this.records.delete(id);", "    this.records.delete(id);"]] },
  { id: 's8', description: 'a deleted record stays in the store', file: R, edits: [["    this.tombstones.set(id, this.now);\n    this.records.delete(id);", "    this.tombstones.set(id, this.now);"]] },
  { id: 's9', description: 'a retirement keeps the source\'s records', file: R, edits: [["    for (const [id, r] of this.records) if (r.source_id === sourceId) this.records.delete(id);\n", ""]] },
  { id: 's10', description: 'a retirement is not remembered', file: R, edits: [["    this.retired.set(sourceId, this.now);\n    for", "    for"]] },
  // native item rules
  { id: 'n1', description: 'a content field is accepted on the native route', file: R, edits: [["  for (const k of Object.keys(item)) if (CONTENT_KEY.test(k)) return 'content_not_accepted';\n", ""]] },
  { id: 'n2', description: 'the text field is not content', file: R, edits: [["^(text|message|", "^(message|"]] },
  { id: 'n3', description: 'an unknown native field is accepted', file: R, edits: [["  for (const k of Object.keys(item)) if (!allowed.has(k)) return 'unknown_field';\n", ""]] },
  { id: 'n4', description: 'a deferral may carry measurements', file: R, edits: [["...(item.kind === 'defer' || item.kind === 'scopes' ? [] : NATIVE_KEYS.measured)", "...NATIVE_KEYS.measured"]] },
  { id: 'n5', description: 'a native time in the future is accepted', file: R, edits: [["  if (item.captured_at > now + params.max_future_skew_s) return 'time_in_future';\n", ""]] },
  { id: 'n6', description: 'the future bound is one second short (native)', file: R, edits: [["item.captured_at > now + params.max_future_skew_s", "item.captured_at >= now + params.max_future_skew_s"]] },
  { id: 'n7', description: 'a native position of 0,0 is accepted', file: R, edits: [[" || (p.lat === 0 && p.lon === 0)) return 'bad_position';", ") return 'bad_position';"]] },
  { id: 'n8', description: 'a native altitude with no reference is accepted', file: R, edits: [["!['msl', 'ellipsoid'].includes(item.altitude.reference))) return 'altitude_without_reference';", "false)) return 'altitude_without_reference';"]] },
  { id: 'n9', description: 'a native received time is not bounded below', file: R, edits: [["!isInt(item.captured_at) || item.captured_at < params.min_captured_at) return 'bad_time';", "!isInt(item.captured_at)) return 'bad_time';"]] },
  { id: 'n10', description: 'a native scope answer of any length is accepted', file: R, edits: [["item.scopes.names.length <= params.scopes_max_entries && ", ""]] },
  // adapter mapping
  { id: 'a1', description: 'a forwarded field that looks like content is stored', file: R, edits: [["  rec.position = { lat: item.lat, lon: item.lon };\n", "  rec.position = { lat: item.lat, lon: item.lon };\n  if (item.text !== undefined) rec.text = item.text;\n"]] },
  { id: 'a2', description: 'an altitude with no reference is stored', file: R, edits: [["const hasRef = item.altitude_ref === 'msl' || item.altitude_ref === 'ellipsoid';", "const hasRef = true;"]] },
  { id: 'a3', description: 'a deferred ping counts as coverage', file: R, edits: [["defer: 'deferred'", "defer: 'coverage'"]] },
  { id: 'a4', description: 'a repeater report counts as coverage', file: R, edits: [["scopes: 'repeater_report' }", "scopes: 'coverage' }"]] },
  { id: 'a5', description: 'an unsupported type is rejected, failing the item', file: R, edits: [["return { status: 'ignored', reason: 'unsupported_type' };", "return { status: 'rejected', reason: 'unsupported_type' };"]] },
  { id: 'a6', description: 'a forwarded time in the future is accepted', file: R, edits: [["  if (item.timestamp > now + params.max_future_skew_s) return reject('time_in_future');\n", ""]] },
  { id: 'a7', description: 'a forwarded position of 0,0 is accepted', file: R, edits: [["  if (item.lat === 0 && item.lon === 0) return reject('bad_position');\n", ""]] },
  { id: 'a8', description: 'the identifier ignores the heard repeaters', file: R, edits: [["if (type === 'TX' || type === 'RX') discriminator = String(item.heard_repeats ?? '').toUpperCase();", "if (type === 'TX' || type === 'RX') discriminator = '';"]] },
  { id: 'a9', description: 'the identifier ignores the source', file: R, edits: [["['coverage-adapter-v1', sourceId, type,", "['coverage-adapter-v1', type,"]] },
  { id: 'a10', description: 'the identifier ignores the longitude', file: R, edits: [["item.timestamp, lat, lon, item.radio_freq", "item.timestamp, lat, item.radio_freq"]] },
  { id: 'a11', description: 'the identifier takes the contact key in', file: R, edits: [["item.radio_freq ?? '', discriminator]", "item.radio_freq ?? '', discriminator, item.contact ?? '']"]] },
  { id: 'a12', description: 'identifiers are not upper-cased', file: R, edits: [["const upper = (s) => s.toUpperCase();", "const upper = (s) => s;"]] },
  { id: 'a13', description: 'an RSSI of 0 is stored as a reading', file: R, edits: [["item.local_rssi !== null && item.local_rssi !== 0) {", "item.local_rssi !== null) {"]] },
  { id: 'a14', description: 'a discovery key need not begin with the short identifier', file: R, edits: [["      if (!upper(item.public_key).startsWith(id.repeater_id)) return reject('repeater_id_key_mismatch');\n", ""]] },
  { id: 'a15', description: 'a received echo may name two repeaters', file: R, edits: [["      if (kind === 'rx' && rec.heard.length !== 1) return reject('bad_heard_repeats');\n", ""]] },
  { id: 'a16', description: 'a received echo may be None', file: R, edits: [["      if (kind === 'rx') return reject('bad_heard_repeats');\n      rec.heard = [];", "      rec.heard = [];"]] },
  { id: 'a17', description: 'an SNR of any size is read', file: R, edits: [["const snrOk = (v) => isNum(v) && v >= -60 && v <= 60;", "const snrOk = (v) => isNum(v);"]] },
  { id: 'a18', description: 'the ping counter is not reported as dropped', file: R, edits: [["export const DROPPED = ['wire_tag', 'ping_counter', 'auto_mode'];", "export const DROPPED = ['wire_tag', 'auto_mode'];"]] },
  { id: 'a19', description: 'a scope name starting with a hash is accepted', file: R, edits: [["&& !n.startsWith('#'))", ")"]] },
  { id: 'a20', description: 'a scope name of 31 bytes is accepted', file: R, edits: [["Buffer.byteLength(n) <= PARAMS.scope_name_max_bytes", "Buffer.byteLength(n) <= PARAMS.scope_name_max_bytes + 1"]] },
  { id: 'a21', description: 'a scope answer may hold 34 names', file: R, edits: [["item.scopes.length > params.scopes_max_entries ||", "item.scopes.length > params.scopes_max_entries + 1 ||"]] },
  { id: 'a22', description: 'a malformed contact key is kept', file: R, edits: [["if (contactOptIn && typeof item.contact === 'string' && /^[0-9A-Fa-f]{8}$/.test(item.contact))", "if (contactOptIn && typeof item.contact === 'string')"]] },
  { id: 'a23', description: 'a failed discovery is read as a node', file: R, edits: [["    if (item.repeater_id === 'None') {\n      rec.none_heard = true;", "    if (false) {\n      rec.none_heard = true;"]] },
  { id: 'a24', description: 'the radio preset is not parsed', file: R, edits: [["    const radio = parseRadioFreq(item.radio_freq);\n    if (!radio) return reject('bad_radio_preset');", "    const radio = parseRadioFreq(item.radio_freq) ?? { frequency_mhz: 1, bandwidth_khz: 1, spreading_factor: 7, coding_rate: 5 };"]] },
  // retention, tombstones, contact key, credential scope, who reads
  { id: 'r1', description: 'a retention setting above 365 days is honoured', file: R, edits: [["Math.min(setup.retention_days, PARAMS.max_retention_days)", "setup.retention_days"]] },
  { id: 'r2', description: 'the retention maximum is 366 days', file: R, edits: [["max_retention_days: 365,", "max_retention_days: 366,"]] },
  { id: 'r3', description: 'tombstones are never forgotten', file: R, edits: [["    for (const [k, t] of this.tombstones) if (this.now - t > keep) this.tombstones.delete(k);\n", ""]] },
  { id: 'r4', description: 'retirements are never forgotten', file: R, edits: [["    for (const [k, t] of this.retired) if (this.now - t > keep) this.retired.delete(k);\n", ""]] },
  { id: 'r5', description: 'tombstones are kept for retention only', file: R, edits: [["(this.dep.retentionDays + this.dep.params.tombstone_extra_days) * 86400", "this.dep.retentionDays * 86400"]] },
  { id: 'r6', description: 'tombstones are forgotten at exactly the keep time', file: R, edits: [["if (this.now - t > keep) this.tombstones.delete(k);", "if (this.now - t >= keep) this.tombstones.delete(k);"]] },
  { id: 'r7', description: 'tombstones are kept 31 days past retention', file: R, edits: [["tombstone_extra_days: 30,", "tombstone_extra_days: 31,"]] },
  { id: 'o1', description: 'the contact key is stored with no opt-in (compatibility route)', file: R, edits: [["if (contactOptIn && typeof item.contact === 'string'", "if (typeof item.contact === 'string'"]] },
  { id: 'o2', description: 'the contact key is stored with no opt-in (native route)', file: R, edits: [["auth.source.contact_opt_in !== true) { delete own.contact_prefix;", "false) { delete own.contact_prefix;"]] },
  { id: 'o3', description: 'a dropped contact key is not listed', file: R, edits: [["  if (!contactOptIn && 'contact' in item) dropped.push('contact');\n", ""]] },
  { id: 'o4', description: 'every source is read as opted in', file: R, edits: [["contactOptIn: auth.source.contact_opt_in === true", "contactOptIn: true"]] },
  { id: 'm1', description: 'a user may create a credential for another user\'s source', file: R, edits: [["source.scope === 'user' && source.owner_user === actor.user;", "source.scope === 'user';"]] },
  { id: 'm2', description: 'a fleet owner may create one for another fleet', file: R, edits: [[" && source.fleet_id !== undefined && source.fleet_id === actor.fleet_id;", ";"]] },
  { id: 'm3', description: 'an Instance Admin may not create one', file: R, edits: [["  if (actor.role === 'instance_admin') return true;\n", ""]] },
  { id: 'm4', description: 'a fleet owner may create one for a source that is not the fleet\'s', file: R, edits: [["source.scope === 'fleet' && source.fleet_id", "source.fleet_id"]] },
  { id: 'm5', description: 'a user may create one for a global source', file: R, edits: [["  if (source.scope === 'global') return false;\n  if (actor.role === 'user') return source.scope === 'user' &&", "  if (actor.role === 'user') return source.scope !== 'fleet' &&"]] },
  { id: 'q1', description: 'a fleet owner reads positions uncoarsened', file: R, edits: [["out.push(coarsen(rec, this.dep.params));", "out.push(rec);"]] },
  { id: 'q2', description: 'positions are rounded to four decimals', file: R, edits: [["coarse_decimals: 3,", "coarse_decimals: 4,"]] },
  { id: 'q3', description: 'a coarsened record keeps its altitude', file: R, edits: [["const { altitude, contact_prefix, observation_id, source_id, captured_at, ...rest } = rec;", "const { contact_prefix, observation_id, source_id, captured_at, ...rest } = rec;"]] },
  { id: 'q4', description: 'a coarsened record keeps the contact key', file: R, edits: [["const { altitude, contact_prefix, observation_id, source_id, captured_at, ...rest } = rec;", "const { altitude, observation_id, source_id, captured_at, ...rest } = rec;"]] },
  { id: 'q5', description: 'an Instance Admin reads raw records', file: R, edits: [["if (reader.role === 'user' && reader.user === src.owner_user) out.push(rec);", "if ((reader.role === 'user' && reader.user === src.owner_user) || reader.role === 'instance_admin') out.push(rec);"]] },
  { id: 'q6', description: 'any fleet owner reads any fleet', file: R, edits: [["src.fleet_id !== undefined && reader.fleet_id === src.fleet_id) out.push", "src.fleet_id !== undefined) out.push"]] },
  { id: 'q7', description: 'a user reads every source', file: R, edits: [["reader.role === 'user' && reader.user === src.owner_user) out.push(rec);", "reader.role === 'user') out.push(rec);"]] },
  { id: 't1', description: 'a fleet owner is given the exact time', file: R, edits: [["captured_at: Math.floor(captured_at / params.coarse_time_s) * params.coarse_time_s,", "captured_at,"]] },
  { id: 't2', description: 'the time is cut to two hours', file: R, edits: [["coarse_time_s: 3600,", "coarse_time_s: 7200,"]] },
  { id: 't3', description: 'a fleet owner is given the observation identifier', file: R, edits: [["const { altitude, contact_prefix, observation_id, source_id, captured_at, ...rest } = rec;\n  const f", "const { altitude, contact_prefix, source_id, captured_at, ...rest } = rec;\n  const f"]] },
  { id: 't4', description: 'a fleet owner is given the source identifier', file: R, edits: [["const { altitude, contact_prefix, observation_id, source_id, captured_at, ...rest } = rec;\n  const f", "const { altitude, contact_prefix, observation_id, captured_at, ...rest } = rec;\n  const f"]] },
  { id: 't5', description: 'the fleet view is not ordered by hour and place', file: R, edits: [["    if (reader.role === 'fleet_owner') out.sort(", "    if (false) out.sort("]] },
  { id: 'x1', description: 'a coordinate tie rounds up, as toFixed does', file: R, edits: [["n = lo % 2n === 0n ? lo : lo + 1n;", "n = lo + 1n;"]] },
  { id: 'x2', description: 'a coordinate tie rounds down', file: R, edits: [["n = lo % 2n === 0n ? lo : lo + 1n;", "n = lo;"]] },
  { id: 'x3', description: 'a coordinate is rounded to five decimals', file: R, edits: [["n = BigInt(a.toFixed(6).replace('.', ''));", "n = BigInt(a.toFixed(6).replace('.', '').replace(/0$/, '1'));"]] },
  { id: 'x4', description: 'a coordinate that rounds to zero keeps its minus sign', file: R, edits: [["return x < 0 && n !== 0n ?", "return x < 0 ?"]] },
  { id: 'x5', description: 'the radio preset is normalised before it enters the identifier', file: R, edits: [["item.timestamp, lat, lon, item.radio_freq ?? ''", "item.timestamp, lat, lon, String(item.radio_freq ?? '').replace(/0,/g, ',')"]] },
  { id: 'x6', description: 'the canonical form does not sort keys', file: R, edits: [["Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))", "Object.fromEntries(Object.entries(x))"]] },
  { id: 'x7', description: 'the canonical form writes a whole number with a fraction', file: R, edits: [["JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x)", "JSON.stringify(v, (k, x) => typeof x === 'number' && Number.isInteger(x) ? `${x}.0` : (x && typeof x === 'object' && !Array.isArray(x)"]] },
  // federation
  { id: 'p1', description: 'a page may be larger than the bound', file: R, edits: [[" || limit > this.dep.params.catchup_max_limit) return err(400, 'bad_request');", ") return err(400, 'bad_request');"]] },
  { id: 'p2', description: 'a page of no events is allowed', file: R, edits: [["!isInt(limit) || limit < 1 ||", "!isInt(limit) ||"]] },
  { id: 'p3', description: 'a cursor of another log is not expired', file: R, edits: [["if (Number(m[1]) !== this.epoch || Number(m[2]) > this.log.length)", "if (Number(m[2]) > this.log.length)"]] },
  { id: 'p4', description: 'a cursor beyond the log is not expired', file: R, edits: [["Number(m[1]) !== this.epoch || Number(m[2]) > this.log.length) return err(410", "Number(m[1]) !== this.epoch) return err(410"]] },
  { id: 'p5', description: 'a rebuilt log keeps its epoch', file: R, edits: [["    this.epoch++;\n", ""]] },
  { id: 'p6', description: 'a reader does not read again from the start after 410', file: R, edits: [["      if (r.error?.code === 'cursor_expired' && this.cursors[key] !== undefined) { delete this.cursors[key]; continue; } // read again from the start\n", ""]] },
  { id: 'p7', description: 'an expired record is sent', file: R, edits: [["      if (e.type === 'observation' && !this.eligible(e.record)) continue; // deleted, retired or expired since: not sent\n", ""]] },
  { id: 'p8', description: 'a superseded record is sent', file: R, edits: [["      if (e.type === 'observation' && this.records.get(e.record.observation_id) !== e.record) continue; // superseded by a later write\n", ""]] },
  { id: 'p9', description: 'a page reports no more events', file: R, edits: [["has_more: i < this.log.length }", "has_more: false }"]] },
  { id: 'p10', description: 'a page reports a cursor that repeats its first event', file: R, edits: [["      last = e.log_seq;\n", "      last = e.log_seq - 1;\n"]] },
  { id: 'p11', description: 'a tombstone event is not applied', file: R, edits: [["if (e.type === 'tombstone') return this.tombstone(e.observation_id) ? 'applied' : 'duplicate';", "if (e.type === 'tombstone') return 'duplicate';"]] },
  { id: 'p12', description: 'a source retirement event is not applied', file: R, edits: [["if (e.type === 'source_retired') return this.retire(e.source_id) ? 'applied' : 'duplicate';", "if (e.type === 'source_retired') return 'duplicate';"]] },
  { id: 'p13', description: 'a reader does not apply what it reads', file: R, edits: [["      for (const e of r.body.events) this.apply(e);\n", ""]] },
  { id: 'p14', description: 'a peer credential of another kind may read', file: R, edits: [["    const auth = this.authenticate(handle, 'peer');", "    const auth = this.authenticate(handle, 'peer', true);"], ["  authenticate(handle, kind) {", "  authenticate(handle, kind, any) {"], ["    if (c.kind !== kind) return err(403, 'wrong_credential_kind');", "    if (c.kind !== kind && !any) return err(403, 'wrong_credential_kind');"]] },
  // the checks
  { id: 'v1', description: 'a request with no expectation is not refused', file: V, edits: [["        if (OPS[step.do] && !step.expect) { sfail('a request with no expectation'); continue; }\n", ""]] },
  { id: 'v2', description: 'a rule no case exercises is not refused', file: V, edits: [["  for (const r of ruleIds) if (!covered.has(r)) fail(`rule ${r} is not exercised by any case`);\n", ""]] },
  { id: 'v3', description: 'a rule that does not exist is not refused', file: V, edits: [["if (!ruleIds.has(r)) cfail(`cites rule ${r}, which does not exist`);", ""]] },
  { id: 'v4', description: 'a body marked invalid that the schema accepts is not refused', file: V, edits: [["          if (step.schema_invalid && valid) sfail('marked schema_invalid, and the schema accepts it');\n", ""]] },
  { id: 'v5', description: 'a fixture that is not the produced body is not refused', file: V, edits: [["          else if (JSON.stringify(readJson(`fixtures/${e.body_fixture}`)) !== JSON.stringify(r.body)) cfail(`fixtures/${e.body_fixture} is not the body this case produces`);\n", ""]] },
  { id: 'v6', description: 'an item reason no case asserts is not refused', file: V, edits: [["  for (const reason of reasons) if (!seenReasons.has(reason)) fail(`item reason ${reason} is asserted by no case`);\n", ""]] },
];

// On a pull request (MUTATION_BASE set) only the mutants on changed lines run; otherwise every mutant does.
const SELECTED = selectChanged(MUTANTS, {
  fileOf: (m) => repoPath(m.file, ROOT),
  patternsOf: (m) => m.edits.map(([from]) => from),
  always: ['scripts/mutation-coverage-ingestion.mjs', 'coverage-ingestion-check.test.mjs'].map((p) => repoPath(p, ROOT)),
});
if (SELECTED.length === 0) { console.log('no mutants in the changed code; nothing to run'); process.exit(0); }

const runTests = () => {
  const r = spawnSync('node', ['--test', '--test-reporter=spec', 'coverage-ingestion-check.test.mjs'], { cwd: ROOT, encoding: 'utf8', timeout: 180000 });
  const out = `${r.stdout}\n${r.stderr}`;
  const named = [...new Set([...out.matchAll(/^✖ (.+?) \(/gm)].map((m) => m[1]))].filter((n) => n !== 'failing tests:');
  return { status: r.status, signal: r.signal, named, out };
};

console.log('control: unmutated tests');
const control = runTests();
if (control.status !== 0 || control.named.length) {
  console.error('control failed; aborting\n', control.out.slice(-2000));
  process.exit(2);
}
console.log('control passed');

let killed = 0;
const survivors = [];
const inconclusive = [];
for (const m of SELECTED) {
  const path = join(ROOT, m.file);
  const backup = readFileSync(path, 'utf8');
  try {
    let text = backup;
    for (const [from, to] of m.edits) {
      const n = text.split(from).length - 1;
      if (n !== 1) throw new Error(`${m.id}: pattern occurs ${n} times, not once: ${from.slice(0, 60)}`);
      text = text.replace(from, () => to);
    }
    if (text === backup) throw new Error(`${m.id}: mutation changed nothing`);
    writeFileSync(path, text);
    console.log(`applied ${m.id}: ${m.description}`);
    const r = runTests();
    if (r.named.length) { killed++; console.log(`  killed by: ${r.named.join('; ')}`); }
    else if (r.status === 0) { survivors.push(m.id); console.log('  SURVIVED'); }
    else { inconclusive.push(m.id); console.log(`  inconclusive (exit ${r.status} ${r.signal ?? ''}, no named failing test)`); }
  } finally {
    writeFileSync(path, backup);
    if (readFileSync(path, 'utf8') !== backup) throw new Error(`${m.file} was not restored`);
  }
}
const after = runTests();
console.log(`${killed} of ${SELECTED.length} mutants killed; survivors: ${survivors.join(', ') || 'none'}; inconclusive: ${inconclusive.join(', ') || 'none'}; baseline after: ${after.status === 0 ? 'passes' : 'FAILS'}`);
process.exit(killed === SELECTED.length && after.status === 0 ? 0 : 1);
