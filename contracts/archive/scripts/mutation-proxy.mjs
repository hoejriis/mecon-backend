#!/usr/bin/env node
/**
 * Mutation check for the Proxy contract checks: the fake Proxy (proxy-reference.mjs) and the validator
 * (validate-proxy.mjs). A fake
 * that no case catches when broken proves nothing, so each rule of a fake is broken once. Run from contracts/:   node archive/scripts/mutation-proxy.mjs
 *
 * It runs the unmutated tests first as a control and aborts if they fail. Each mutant then breaks one rule in the
 * source (the pattern must occur exactly once) and runs `node --test proxy-check.test.mjs`. A mutant counts as
 * killed only when the run names at least one failing test; a crash, a syntax error or a timeout is
 * "inconclusive", never a kill. Each file is compared with its backup and restored in a `finally`. Any survivor,
 * inconclusive mutant or failing control makes the exit code non-zero.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoPath, selectChanged } from '../../scripts/lib/select-changed.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const P = 'archive/proxy-reference.mjs';
const VP = 'archive/validate-proxy.mjs';


/** @type {Array<{id:string, description:string, file:string, edits:Array<[string,string]>}>} */
const MUTANTS = [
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
  { id: "vp16", description: "a provisional route in a non-draft contract is accepted", file: VP, edits: [["if (routes.allowlist.some((r) => r.provisional) &&", "if (false &&"]] },
  { id: "pr48", description: "the log carries the x-api-key header", file: P, edits: [["this.record('request_forwarded', { deployment_id: dep, instance_id: t.instance, route_id: route.id,", "this.record('request_forwarded', { reason: h['x-api-key'], deployment_id: dep, instance_id: t.instance, route_id: route.id,"]] },
  { id: "pr49", description: "the x-api-key header is removed before forwarding", file: P, edits: [["if (HOP_BY_HOP.includes(k) || k === 'forwarded' ||", "if (HOP_BY_HOP.includes(k) || k === 'x-api-key' || k === 'forwarded' ||"]] },
  { id: "vp17", description: "a provisional route is accepted now that every route is published", file: VP, edits: [["  if (routes.allowlist.some((r) => r.provisional)) fail('routes.json: a route is provisional, but every route now comes from a published contract');\n", ""]] },
  { id: "vp18", description: "the compatibility route without the x-api-key pass-through is accepted", file: VP, edits: [["  if (!contract.forwarding.passed_unchanged.includes('x-api-key') || !routes.allowlist.some", "  if (false && !routes.allowlist.some"]] },
  { id: "vp19", description: "the federation operations are read as public routes", file: VP, edits: [["    const ops = operations(`${d}/openapi.yaml`).filter((o) => !o.tags.includes(INTERNAL_TAG));", "    const ops = operations(`${d}/openapi.yaml`);"]] },
  { id: "rn-d14", description: "the Proxy does not forward the rotation", file: 'archive/proxy/v1/routes.json', edits: [["reader-api.rotateCoverageCredential", "reader-api.rotateCoverageCredentialX"]] },
];

// On a pull request (MUTATION_BASE set) only the mutants on changed lines run; otherwise every mutant does.
const SELECTED = selectChanged(MUTANTS, {
  fileOf: (m) => repoPath(m.file, ROOT),
  patternsOf: (m) => m.edits.map(([from]) => from),
  always: ['archive/scripts/mutation-proxy.mjs', 'archive/proxy-check.test.mjs'].map((p) => repoPath(p, ROOT)),
});
if (SELECTED.length === 0) { console.log('no mutants in the changed code; nothing to run'); process.exit(0); }

const runTests = () => {
  const r = spawnSync('node', ['--test', '--test-reporter=spec', 'archive/proxy-check.test.mjs'], { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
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
