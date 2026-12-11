#!/usr/bin/env node
/**
 * Mutation check for the broker and Proxy contract checks: the fake broker, device, Backend and Proxy
 * (broker-reference.mjs, proxy-reference.mjs) and the validators (validate-broker.mjs, validate-proxy.mjs). A fake
 * that no case catches when broken proves nothing, so each rule of a fake is broken once. Run from contracts/:   node scripts/mutation-broker-proxy.mjs
 *
 * It runs the unmutated tests first as a control and aborts if they fail. Each mutant then breaks one rule in the
 * source (the pattern must occur exactly once) and runs `node --test broker-proxy-check.test.mjs`. A mutant counts as
 * killed only when the run names at least one failing test; a crash, a syntax error or a timeout is
 * "inconclusive", never a kill. Each file is compared with its backup and restored in a `finally`. Any survivor,
 * inconclusive mutant or failing control makes the exit code non-zero.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoPath, selectChanged } from './lib/select-changed.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const B = 'broker-reference.mjs';
const P = 'proxy-reference.mjs';
const VB = 'validate-broker.mjs';
const VP = 'validate-proxy.mjs';


/** @type {Array<{id:string, description:string, file:string, edits:Array<[string,string]>}>} */
const MUTANTS = [
  { id: "bk2", description: "a wildcard device level is covered by a literal ACL level", file: B, edits: [["    if (r[i] !== a[i]) return false;\n  }\n  return a.length === r.length;", "  }\n  return a.length === r.length;"]] },
  { id: "bk3", description: "a device may publish ev/#", file: B, edits: [["`${root}/ev/+`],", "`${root}/ev/#`],"]] },
  { id: "bk35", description: "a device may not subscribe to its own probe", file: B, edits: [["subscribe: [`\${root}/req`, `\${root}/probe`]", "subscribe: [`\${root}/req`]"]] },
  { id: "bk36", description: "a device may subscribe to every probe", file: B, edits: [["subscribe: [`\${root}/req`, `\${root}/probe`]", "subscribe: [`\${root}/req`, 'mecon/+/probe']"]] },
  { id: "bk37", description: "a Backend may subscribe to its devices' probes", file: B, edits: [["`mecon/\${d}/ev/+`])", "`mecon/\${d}/ev/+`, `mecon/\${d}/probe`])"]] },
  { id: "bk4", description: "a Backend publishes req of every device", file: B, edits: [["publish: ids.map((d) => `mecon/${d}/req`)", "publish: ids.map(() => 'mecon/+/req')"]] },
  { id: "bk5", description: "a Backend subscribes to every device", file: B, edits: [["subscribe: ids.flatMap((d) => [`mecon/${d}/resp`, `mecon/${d}/status`, `mecon/${d}/ev/+`])", "subscribe: ids.flatMap(() => ['mecon/+/resp', 'mecon/+/status', 'mecon/+/ev/+'])"]] },
  { id: "bk6", description: "TLS below 1.2 is accepted", file: B, edits: [["if (!plain && !tlsAtLeast(tlsVersion ?? '1.2', this.config.min_tls)) return", "if (false) return"]] },
  { id: "bk7", description: "plain transports are accepted in the private profile", file: B, edits: [["if (plain && !this.config.allow_plain) return", "if (false) return"]] },
  { id: "bk8", description: "a wrong credential is accepted", file: B, edits: [["|| login.credential !== credential) return", "|| false) return"]] },
  { id: "bk9", description: "any client id is accepted", file: B, edits: [["if (client !== username) return", "if (false) return"]] },
  { id: "bk10", description: "a second connection with the same login does not take over", file: B, edits: [["if (old) { closed.push(client); this.drop(client, false); }", "if (old) { return { accepted: false, reason: 'already_connected', closed: [] }; }"]] },
  { id: "bk12", description: "an unclean close publishes no will", file: B, edits: [["if (!clean && c.will) {", "if (false) {"]] },
  { id: "bk13", description: "a clean close publishes the will", file: B, edits: [["if (!clean && c.will) {", "if (c.will) {"]] },
  { id: "bk17", description: "a restart keeps retained messages", file: B, edits: [["    this.conns.clear();\n    this.retained.clear();", "    this.conns.clear();"]] },
  { id: "bk18", description: "a retained message is not delivered on subscribe", file: B, edits: [["if (topicMatches(filter, topic)) c.listener?.({ broker: this.name, topic, payload, retained: true });", ""]] },
  { id: "bk19", description: "a denied publish is delivered anyway", file: B, edits: [["if (!c.acl.publish.some((p) => topicMatches(p, topic))) return { acknowledged: true, delivered_to: [], reason: 'not_authorized' };", ""]] },
  { id: "bk20", description: "a denied subscribe is granted", file: B, edits: [["if (!c.acl.subscribe.some((p) => aclCovers(p, filter))) return { granted: false, reason: 'not_authorized' };", ""]] },
  { id: "bk21", description: "a device keeps its first broker connection when it uses the other", file: B, edits: [["if (this.on && this.on !== brokerName) this.disconnect(true);", ""]] },
  { id: "bk22", description: "a device sends offline before a deliberate close", file: B, edits: [["if (clean && this.kind === 'connector') this.brokers", "if (clean) this.brokers"]] },
  { id: "bk22b", description: "a Connector does not publish offline before a deliberate close", file: B, edits: [["if (clean && this.kind === 'connector') this.brokers", "if (false) this.brokers"]] },
  { id: "bk23", description: "a retained online status counts as a fresh sighting", file: B, edits: [["confirmed: on && !retained, fresh_at: on && !retained ? this.clock() : null", "confirmed: on, fresh_at: on ? this.clock() : null"]] },
  { id: "bk23b", description: "a stale status never expires", file: B, edits: [["&& this.clock() - x.fresh_at <= STALE_AFTER_S", ""]] },
  { id: "bk23c", description: "the stale margin is one republish period", file: B, edits: [["export const STALE_AFTER_S = 2 * REPUBLISH_S;", "export const STALE_AFTER_S = REPUBLISH_S;"]] },
  { id: "bk23d", description: "the stale margin is three republish periods", file: B, edits: [["export const STALE_AFTER_S = 2 * REPUBLISH_S;", "export const STALE_AFTER_S = 3 * REPUBLISH_S;"]] },
  { id: "bk23e", description: "an older online broker is not inferred offline", file: B, edits: [["return up.slice(0, 1).map(([b]) => b);", "return up.map(([b]) => b);"]] },
  { id: "bk23f", description: "a dropped link is never expired by the broker", file: B, edits: [["if (c.lostAt !== null && now - c.lostAt >= 1.5 * c.keepalive) out.push", "if (false) out.push"]] },
  { id: "bk23g", description: "a dropped link is expired after one keepalive", file: B, edits: [["now - c.lostAt >= 1.5 * c.keepalive", "now - c.lostAt >= c.keepalive"]] },
  { id: "bk23h", description: "a vanished device is not marked lost", file: B, edits: [["this.brokers[this.on].markLost(this.spec.username);", ""]] },
  { id: "bk23i", description: "the device keepalive is 30 s", file: B, edits: [["keepalive_s: this.kind === 'device' ? 20 : 30", "keepalive_s: 30"]] },
  { id: "bk24", description: "a Backend counts a duplicate", file: B, edits: [["if (this.seen.has(key)) { this.duplicates++; return; }", ""]] },
  { id: "bk25", description: "a Backend de-duplicates without the epoch", file: B, edits: [["`${device}|${name}|${body.epoch}|${body.seq}`", "`${device}|${name}|${body.seq}`"]] },
  { id: "bk26", description: "a Backend picks the older online broker", file: B, edits: [["up.sort((a, b) => b[1].fresh_at - a[1].fresh_at || b[1].order - a[1].order);", "up.sort((a, b) => a[1].fresh_at - b[1].fresh_at || a[1].order - b[1].order);"]] },
  { id: "bk27", description: "a Backend repeats a request by itself", file: B, edits: [["if (this.commands[requestId] && !retry) return { published: false, reason: 'already_attempted' };", ""]] },
  { id: "bk28", description: "a Backend keeps presence of a broker that closed", file: B, edits: [["  closedBy(brokerName) {\n    this.attached.delete(brokerName);\n    for (const p of Object.values(this.presence)) delete p[brokerName];\n  }", "  closedBy(brokerName) {\n    this.attached.delete(brokerName);\n  }"]] },
  { id: "bk29", description: "a Backend publishes a request with no broker online", file: B, edits: [["if (!target) return { published: false, reason: this.state(device) === 'unknown' ? 'presence_unknown' : 'no_online_broker' };", "if (!target) return { published: true, broker: null, delivered_to: [] };"]] },
  { id: "bk30", description: "a Backend request is retained", file: B, edits: [["const retain = false;", "const retain = true;"]] },
  { id: "vb1", description: "an empty expectation object matches anything", file: VB, edits: [["if (!keys.length) return Object.keys(actual).length === 0;", "if (!keys.length) return true;"]] },
  { id: "vb2", description: "a denied publish needs no witness", file: VB, edits: [["if (!witnesses.length) errors.push(", "if (false) errors.push("]] },
  { id: "vb3", description: "a step that asserts nothing is accepted", file: VB, edits: [["if (!ACTION_ONLY.has(s.do)) errors.push(`${at}: a step that asserts nothing`);", ""]] },
  { id: "vb4", description: "an uncited rule is accepted", file: VB, edits: [["for (const r of ruleIds) if (!cited.has(r) && !unverified.has(r)) fail(", "for (const r of ruleIds) if (false) fail("]] },
  { id: "vb5", description: "an ACL entry no case shows allowed is accepted", file: VB, edits: [["if (!allowed.has(`${role}:${dir2}:${kind}`)) fail(", "if (false) fail("]] },
  { id: "vb6", description: "a case citing a rule that does not exist is accepted", file: VB, edits: [["if (!ruleIds.has(r)) fail(`${c.id} cites a rule that does not exist: ${r}`);", ""]] },
  { id: "vb7", description: "the inbox is not compared", file: VB, edits: [["if (!same(topics, inbox[who] ?? []))", "if (false)"]] },
  { id: "pr2", description: "refused registrations are not rate limited", file: P, edits: [["if (recent >= this.config.registration_failures_per_minute) return refuse('rate_limited');", ""]] },
  { id: "pr3", description: "a broker login is accepted as a tunnel credential", file: P, edits: [["|| c.kind !== 'tunnel'", ""]] },
  { id: "pr4", description: "a credential registers another Deployment", file: P, edits: [["if (c.deployment !== deployment) return refuse('deployment_mismatch');", ""]] },
  { id: "pr5", description: "a credential registers another instance", file: P, edits: [["if (c.instance && c.instance !== instance) return refuse('instance_mismatch');", ""]] },
  { id: "pr6", description: "a Deployment binds a name it was not granted", file: P, edits: [["if (names.some((n) => !c.names.includes(n))) return refuse('name_not_granted');", ""]] },
  { id: "pr7", description: "a name another Deployment holds is bound", file: P, edits: [["if (names.some((n) => this.tunnels.some((t) => this.liveTunnel(t) && t.deployment !== deployment && t.names.includes(n)))) return refuse('name_in_use');", ""]] },
  { id: "pr8", description: "a second live registration of an instance is accepted", file: P, edits: [["if (this.tunnels.some((t) => this.liveTunnel(t) && t.deployment === deployment && t.instance === instance)) return refuse('instance_in_use');", ""]] },
  { id: "pr9", description: "a registration with no common version is accepted", file: P, edits: [["if (!version) return refuse('unsupported_version');", ""]] },
  { id: "pr10", description: "a revoked credential is accepted", file: P, edits: [["|| this.revoked.has(credential) ||", "||"]] },
  { id: "pr11", description: "an expired credential is accepted", file: P, edits: [["|| this.now >= c.ttl_s) return refuse('credential_invalid')", ") return refuse('credential_invalid')"]] },
  { id: "pr13", description: "an absolute-form target is accepted", file: P, edits: [["if (/^[a-z][a-z0-9+.-]*:\\/\\//i.test(target)) return 'bad_request';", ""]] },
  { id: "pr14", description: "an encoded separator or dot is accepted", file: P, edits: [["if (/%(2f|5c|2e|00)/i.test(path) || /%00/i.test(target)) return 'bad_path';", ""]] },
  { id: "pr15", description: "a dot segment is accepted", file: P, edits: [["if (segs.some((s) => s === '.' || s === '..')) return 'bad_path';", ""]] },
  { id: "pr16", description: "an empty segment is accepted", file: P, edits: [["if (path.includes('//') || segs.slice(0, -1).some((s) => s === '')) return 'bad_path';", ""]] },
  { id: "pr17", description: "a backslash or control character is accepted", file: P, edits: [["if (/[\\\\\\u0000-\\u001f\\u007f]/.test(target)) return 'bad_path';", ""]] },
  { id: "pr18", description: "a fragment is accepted", file: P, edits: [["if (target.includes('#')) return 'bad_path';", ""]] },
  { id: "pr19", description: "a server name mismatch is accepted", file: P, edits: [["if (sni !== name) return refuse('misdirected');", ""]] },
  { id: "pr20", description: "a path outside the allowlist is forwarded as method not allowed", file: P, edits: [["if (!hits.length) return refuse('not_found');", ""]] },
  { id: "pr21", description: "any method on an allowlisted path is forwarded", file: P, edits: [["const route = hits.find((r) => r.method === method);", "const route = hits[0];"]] },
  { id: "pr22", description: "a declared oversized body is forwarded", file: P, edits: [["if (declared !== undefined && declared > limit) return refuse('payload_too_large', { route_id: route.id });", ""]] },
  { id: "pr23", description: "an undeclared oversized body is forwarded", file: P, edits: [["if (declared === undefined && body_bytes > limit) {", "if (false) {"]] },
  { id: "pr24", description: "an oversized body at the bound is refused", file: P, edits: [["if (declared !== undefined && declared > limit)", "if (declared !== undefined && declared >= limit)"]] },
  { id: "pr25", description: "an oversized header block is forwarded", file: P, edits: [["if (headerBytes > this.config.max_header_bytes) return refuse('header_too_large');", ""]] },
  { id: "pr26", description: "a routing header from the client reaches the Backend", file: P, edits: [["|| k.startsWith('x-mecon-')) continue;", ") continue;"]] },
  { id: "pr27", description: "a hop-by-hop header reaches the Backend", file: P, edits: [["if (HOP_BY_HOP.includes(k) || k === 'forwarded'", "if (k === 'forwarded'"]] },
  { id: "pr28", description: "the client address header is not rebuilt", file: P, edits: [["    seen['x-forwarded-for'] = client;\n", ""]] },
  { id: "pr29", description: "another Deployment tunnel can take the request", file: P, edits: [["this.liveTunnel(t) && t.deployment === dep);\n    if (!live.length)", "this.liveTunnel(t));\n    if (!live.length)"]] },
  { id: "pr30", description: "a request is not refused with no live tunnel", file: P, edits: [["if (!live.length) return refuse('upstream_unavailable', { retry_after: true, route_id: route.id });", "if (!live.length) return { status: 200, code: null, answered_by: 'proxy', forwarded_to: null };"]] },
  { id: "pr31", description: "concurrent requests are not bounded", file: P, edits: [["} else if ((this.inflight[dep] ?? 0) >= this.config.max_concurrent_requests) {", "} else if (false) {"]] },
  { id: "pr32", description: "streams are not bounded", file: P, edits: [["if (open >= this.config.max_streams) return refuse('overloaded', { retry_after: true, route_id: route.id });", ""]] },
  { id: "pr33", description: "a lost tunnel after sending is reported as success", file: P, edits: [["return { ...base, status: 502, code: 'outcome_unknown', answered_by: 'proxy' };", "return { ...base, status: 200, code: null, answered_by: 'proxy' };"]] },
  { id: "pr34", description: "a timeout is reported as outcome unknown with the wrong status", file: P, edits: [["return { ...base, status: 504, code: 'upstream_timeout', answered_by: 'proxy' };", "return { ...base, status: 502, code: 'upstream_timeout', answered_by: 'proxy' };"]] },
  { id: "pr35", description: "a forwarded request writes to storage", file: P, edits: [["(this.upstreamLog[t.key] ??= []).push(received);", "(this.upstreamLog[t.key] ??= []).push(received);\n    this.storageWrites++;"]] },
  { id: "pr36", description: "the log carries the request path", file: P, edits: [["this.record('request_forwarded', { deployment_id: dep, instance_id: t.instance, route_id: route.id,", "this.record('request_forwarded', { path: target, deployment_id: dep, instance_id: t.instance, route_id: route.id,"]] },
  { id: "pr37", description: "the log carries the query in a listed field", file: P, edits: [["this.record('request_forwarded', { deployment_id: dep, instance_id: t.instance, route_id: route.id,", "this.record('request_forwarded', { reason: target, deployment_id: dep, instance_id: t.instance, route_id: route.id,"]] },
  { id: "pr38", description: "a full stream buffer drops data instead of pausing", file: P, edits: [["if (st.buffered + bytes > this.config.stream_buffer_bytes) {", "if (false) {"]] },
  { id: "pr39", description: "a slow consumer is never closed", file: P, edits: [["if (st.open && st.pausedAt !== null && this.now - st.pausedAt >= this.config.slow_consumer_s) this.closeStream(st.id, 'slow_consumer');", ""]] },
  { id: "pr40", description: "a lost tunnel leaves its streams open", file: P, edits: [["    for (const id of [...t.streams]) this.closeStream(id, reason);\n", ""]] },
  { id: "pr41", description: "a revoked credential keeps its tunnel", file: P, edits: [["else if (this.revoked.has(t.credential) && this.now - this.revokedAt[t.credential] >= 0) this.closeTunnel(t, 'credential_revoked');", ""]] },
  { id: "pr42", description: "an expired credential keeps its tunnel", file: P, edits: [["else if (this.now >= c.ttl_s) this.closeTunnel(t, 'credential_expired');", ""]] },
  { id: "pr43", description: "a silent tunnel is never closed", file: P, edits: [["if (this.now - t.lastSeen > this.config.tunnel_liveness_s) this.closeTunnel(t, 'liveness');", ""]] },
  { id: "pr44", description: "the reconnect delay has no cap", file: P, edits: [["Math.min(cap, base * 2 ** attempt)", "base * 2 ** attempt"]] },
  { id: "pr45", description: "the reconnect jitter can reach zero", file: P, edits: [["delay * (0.5 + 0.5 * factor)", "delay * factor"]] },
  { id: "pr46", description: "a paused stream is not resumed when the client reads", file: P, edits: [["if (st.pausedAt !== null && st.buffered + 1 <= this.config.stream_buffer_bytes) st.pausedAt = null;", ""]] },
  { id: "vp1", description: "an allowlist entry a document does not publish is accepted", file: VP, edits: [["if (!same(want, got)) fail(`routes.json allowlist for", "if (false) fail(`routes.json allowlist for"]] },
  { id: "vp2", description: "an internal list that differs from its document is accepted", file: VP, edits: [["if (!same(want, got)) fail(`routes.json never_forwarded", "if (false) fail(`routes.json never_forwarded"]] },
  { id: "vp3", description: "an unexercised refusal is accepted", file: VP, edits: [["if (!codes.has(code)) fail(", "if (false) fail("]] },
  { id: "vp4", description: "an unexercised allowlisted route is accepted", file: VP, edits: [["if (!forwardedRoutes.has(r.id)) fail(", "if (false) fail("]] },
  { id: "vp5", description: "an unrefused internal route is accepted", file: VP, edits: [["if (!refusedInternal.has(", "if (false && !refusedInternal.has("]] },
  { id: "vp6", description: "an uncited rule is accepted", file: VP, edits: [["for (const r of ruleIds) if (!cited.has(r)) fail(", "for (const r of ruleIds) if (false) fail("]] },
  { id: "vp7", description: "a log case with no marker is accepted", file: VP, edits: [["if (!world.markers.some((m) => text.includes(m))) fail(", "if (false) fail("]] },
  { id: "vp8", description: "a 2xx answer the Backend did not give is accepted", file: VP, edits: [["if (r.status >= 200 && r.status < 300 && r.answered_by !== 'upstream') errors.push(", "if (false) errors.push("]] },
  { id: "vp9", description: "a refused request that was forwarded is accepted", file: VP, edits: [["r.forwarded_to !== null) errors.push(`${at}: invariant: a refused request was forwarded`)", "false) errors.push(`${at}: invariant: a refused request was forwarded`)"]] },
  { id: "vp10", description: "a request forwarded to another Deployment is accepted", file: VP, edits: [["if (!r.forwarded_to.startsWith(`${dep}/`)) errors.push(", "if (false) errors.push("]] },
  { id: "vp11", description: "a durable write is accepted", file: VP, edits: [["if (proxy.storageWrites !== 0) errors.push(", "if (false) errors.push("]] },
  { id: "vp12", description: "a marker in the log is accepted", file: VP, edits: [["if (markers.some((m) => JSON.stringify(proxy.log).includes(m))) errors.push(", "if (false) errors.push("]] },
  { id: "vp13", description: "a log field outside the contract is accepted", file: VP, edits: [["if (proxy.log.some((e) => Object.keys(e).some((k) => !ALLOWED_LOG_FIELDS.includes(k)))) errors.push(", "if (false) errors.push("]] },
  { id: "vp14", description: "a body-limit case needs no body at the bound", file: VP, edits: [["if (!c.steps.some((s) => s.do === 'request' && s.expect.status === 200 && s.body_bytes === bound)) fail(", "if (false) fail("]] },
  { id: "vp15", description: "the upstream_saw header check is skipped", file: VP, edits: [["for (const h of saw.headers_absent ?? []) if (h in u.headers) errors.push(", "for (const h of saw.headers_absent ?? []) if (false) errors.push("]] },
  { id: "pr1", description: "a registration over plaintext is accepted", file: P, edits: [["if (tls === 'none' || TLS_ORDER.indexOf(tls) < TLS_ORDER.indexOf('1.2')) return refuse('tls_required');", ""]] },
  { id: "pr12", description: "plaintext on the public side is forwarded", file: P, edits: [["if (scheme !== 'https' || TLS_ORDER.indexOf(tls) < TLS_ORDER.indexOf('1.2')) {", "if (false) {"]] },
  { id: "pr12b", description: "TLS below 1.2 on the public side is forwarded", file: P, edits: [["if (scheme !== 'https' || TLS_ORDER.indexOf(tls) < TLS_ORDER.indexOf('1.2')) {", "if (scheme !== 'https') {"]] },
  { id: "pr12c", description: "a transport refusal is given an HTTP status", file: P, edits: [["return { status: null, code: 'tls_required', answered_by: 'none', forwarded_to: null };", "return { status: 403, code: 'tls_required', answered_by: 'none', forwarded_to: null };"]] },
  { id: "pr47", description: "a tunnel found dead is not closed", file: P, edits: [["      this.closeTunnel(t, 'tunnel_lost');\n      return { ...base, status: 502", "      return { ...base, status: 502"]] },
  { id: "bk31", description: "a retained online is unknown for ever", file: B, edits: [["&& this.clock() - x.retained_at <= STALE_AFTER_S);\n    return unknown", "&& true);\n    return unknown"]] },
  { id: "bk32", description: "a retained online is offline, never unknown", file: B, edits: [["return unknown ? 'unknown' : 'offline';", "return 'offline';"]] },
  { id: "bk33", description: "a refusal does not tell unknown from offline", file: B, edits: [["reason: this.state(device) === 'unknown' ? 'presence_unknown' : 'no_online_broker'", "reason: 'no_online_broker'"]] },
  { id: "bk34", description: "a request is published to an unknown device", file: B, edits: [["if (!target) return { published: false, reason: this.state(device)", "if (!target && this.state(device) !== 'unknown') return { published: false, reason: this.state(device)"]] },
  { id: "vb8", description: "a case citing a rule marked to verify is accepted", file: VB, edits: [["if (unverified.has(r)) fail(", "if (false) fail("]] },
  { id: "vp16", description: "a provisional route in a non-draft contract is accepted", file: VP, edits: [["if (routes.allowlist.some((r) => r.provisional) &&", "if (false &&"]] },
  { id: "pr39", description: "the log carries the x-api-key header", file: P, edits: [["this.record('request_forwarded', { deployment_id: dep, instance_id: t.instance, route_id: route.id,", "this.record('request_forwarded', { reason: h['x-api-key'], deployment_id: dep, instance_id: t.instance, route_id: route.id,"]] },
  { id: "pr40", description: "the x-api-key header is removed before forwarding", file: P, edits: [["if (HOP_BY_HOP.includes(k) || k === 'forwarded' ||", "if (HOP_BY_HOP.includes(k) || k === 'x-api-key' || k === 'forwarded' ||"]] },
  { id: "vp17", description: "a provisional route is accepted now that every route is published", file: VP, edits: [["  if (routes.allowlist.some((r) => r.provisional)) fail('routes.json: a route is provisional, but every route now comes from a published contract');\n", ""]] },
  { id: "vp18", description: "the compatibility route without the x-api-key pass-through is accepted", file: VP, edits: [["  if (!contract.forwarding.passed_unchanged.includes('x-api-key') || !routes.allowlist.some", "  if (false && !routes.allowlist.some"]] },
  { id: "vp19", description: "the federation operations are read as public routes", file: VP, edits: [["    const ops = operations(`${d}/openapi.yaml`).filter((o) => !o.tags.includes(INTERNAL_TAG));", "    const ops = operations(`${d}/openapi.yaml`);"]] },
];

// On a pull request (MUTATION_BASE set) only the mutants on changed lines run; otherwise every mutant does.
const SELECTED = selectChanged(MUTANTS, {
  fileOf: (m) => repoPath(m.file, ROOT),
  patternsOf: (m) => m.edits.map(([from]) => from),
  always: ['scripts/mutation-broker-proxy.mjs', 'broker-proxy-check.test.mjs'].map((p) => repoPath(p, ROOT)),
});
if (SELECTED.length === 0) { console.log('no mutants in the changed code; nothing to run'); process.exit(0); }

const runTests = () => {
  const r = spawnSync('node', ['--test', '--test-reporter=spec', 'broker-proxy-check.test.mjs'], { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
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
