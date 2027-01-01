#!/usr/bin/env node
/**
 * Mutation check for the endpoint discovery and failover contract checks: the fake client and fake Deployment
 * (endpoint-discovery-reference.mjs) and the validator (validate-endpoint-discovery.mjs). A fake that no case catches
 * when broken proves nothing, so each rule of the fake and each check of the validator is broken once.
 * Run from contracts/:   node scripts/mutation-endpoint-discovery.mjs
 *
 * It runs the unmutated tests first as a control and aborts if they fail. Each mutant then breaks one rule in the
 * source (the pattern must occur exactly once), in a private copy of this directory, and runs `node --test endpoint-discovery-check.test.mjs`. A mutant counts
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
const R = 'endpoint-discovery-reference.mjs';
const V = 'validate-endpoint-discovery.mjs';
const W = 'endpoint-discovery-wire.mjs';

/** @type {Array<{id:string, description:string, file:string, edits:Array<[string,string]>}>} */
const MUTANTS = [
  // the catalogue check
  { id: "ca1", description: "a catalogue of an enrolling client is accepted with any signature", file: R, edits: [["    if (!verifySig(doc.root_key, strip(doc), doc.signature)) return { ok: false, reason: 'bad_signature' };\n  } else {", "  } else {"]] },
  { id: "ca1b", description: "a catalogue of an enrolled client is accepted with any signature", file: R, edits: [["    if (!verifySig(doc.root_key, strip(doc), doc.signature)) return { ok: false, reason: 'bad_signature' };\n    if (doc.version < pinned.version)", "    if (doc.version < pinned.version)"]] },
  { id: "ca2", description: "an enrolling client accepts a catalogue of another Deployment than the invitation", file: R, edits: [["    if (doc.deployment_id !== invitation.deployment_id) return { ok: false, reason: 'deployment_mismatch' };\n", ""]] },
  { id: "ca3", description: "an enrolled client accepts a catalogue of another Deployment", file: R, edits: [["    if (doc.deployment_id !== pinned.deployment_id) return { ok: false, reason: 'deployment_mismatch' };\n", ""]] },
  { id: "ca4", description: "the genesis key need be neither the invitation's nor the one the id is the hash of", file: R, edits: [["    if (invitation.genesis_key ? doc.genesis_key !== invitation.genesis_key : deploymentIdOf(doc.genesis_key) !== doc.deployment_id) return { ok: false, reason: 'genesis_mismatch' };\n", ""]] },
  { id: "ca4b", description: "the Deployment id is the hash of the root key, not the genesis key", file: R, edits: [["deploymentIdOf(doc.genesis_key) !== doc.deployment_id", "deploymentIdOf(doc.root_key) !== doc.deployment_id"]] },
  { id: "ca5", description: "a link of the chain at enrolment need not verify", file: R, edits: [["for (const l of doc.root_chain ?? []) {\n      if (l.from !== at || !verifySig(l.from, { from: l.from, to: l.to }, l.signature)) return", "for (const l of doc.root_chain ?? []) {\n      if (false) return"]] },
  { id: "ca5b", description: "a link at enrolment need not start where the last ended", file: R, edits: [["for (const l of doc.root_chain ?? []) {\n      if (l.from !== at || !verifySig(", "for (const l of doc.root_chain ?? []) {\n      if (!verifySig("]] },
  { id: "ca6", description: "a chain at enrolment need not end at the signing key", file: R, edits: [["\n    if (at !== doc.root_key) return { ok: false, reason: 'bad_chain' };\n    if (!verifySig", "\n    if (!verifySig"]] },
  { id: "ca7", description: "a root with no chain from the held root is accepted", file: R, edits: [["      if (from < 0) return { ok: false, reason: 'unknown_root' };\n      let at = pinned.root_key;", "      let at = pinned.root_key;\n      if (from < 0) { at = doc.root_key; }"]] },
  { id: "ca8", description: "a link of the chain of an enrolled client need not verify", file: R, edits: [["for (const l of links.slice(from)) {\n        if (l.from !== at || !verifySig(l.from, { from: l.from, to: l.to }, l.signature)) return", "for (const l of links.slice(from)) {\n        if (false) return"]] },
  { id: "ca8b", description: "a link of the chain of an enrolled client need not start where the last ended", file: R, edits: [["for (const l of links.slice(from)) {\n        if (l.from !== at || !verifySig(", "for (const l of links.slice(from)) {\n        if (!verifySig("]] },
  { id: "ca9", description: "a chain of an enrolled client need not end at the signing key", file: R, edits: [["      if (at !== doc.root_key) return { ok: false, reason: 'bad_chain' };\n    }", "    }"]] },
  { id: "ca10", description: "a rollback is accepted", file: R, edits: [["    if (doc.version < pinned.version) return { ok: false, reason: 'rollback' };\n", ""]] },
  { id: "ca10b", description: "the same version is refused as a rollback", file: R, edits: [["doc.version < pinned.version", "doc.version <= pinned.version"]] },
  { id: "ca11", description: "an expired catalogue is accepted", file: R, edits: [["  if (now >= doc.expires_at) return { ok: false, reason: 'expired' };\n", ""]] },
  { id: "ca11b", description: "a catalogue is valid up to and including its expiry second", file: R, edits: [["now >= doc.expires_at) return", "now > doc.expires_at) return"]] },
  { id: "ca12", description: "an origin need not be https", file: R, edits: [["if (!/^https:\\/\\/[A-Za-z0-9.-]+(:\\d{1,5})?$/.test(e.origin ?? '')) return", "if (false) return"]] },
  { id: "ca12b", description: "an origin may carry a path", file: R, edits: [["[A-Za-z0-9.-]+(:\\d{1,5})?$/.test(e.origin ?? '')", "[A-Za-z0-9./-]+(:\\d{1,5})?$/.test(e.origin ?? '')"]] },
  { id: "ca12c", description: "an origin with a path is called insecure", file: R, edits: [["/^https:\\/\\//.test(e.origin ?? '') ? 'origin_has_path' : 'insecure_origin'", "/^https:\\/\\//.test(e.origin ?? '') ? 'insecure_origin' : 'origin_has_path'"]] },
  { id: "ca13", description: "an endpoint id may repeat", file: R, edits: [["    if (ids.has(e.id)) return { ok: false, reason: 'duplicate_endpoint' };\n", ""]] },
  { id: "ca14", description: "an unknown kind is accepted", file: R, edits: [["    if (!(e.kind in KIND_RANK)) return { ok: false, reason: 'unknown_kind' };\n", ""]] },
  { id: "ca15", description: "any number of endpoints is accepted", file: R, edits: [["  if (doc.endpoints.length > p.max_endpoints) return { ok: false, reason: 'too_many_endpoints' };\n", ""]] },
  { id: "ca15b", description: "eight endpoints are too many", file: R, edits: [["doc.endpoints.length > p.max_endpoints", "doc.endpoints.length >= p.max_endpoints"]] },
  { id: "ca16", description: "any validity is accepted", file: R, edits: [["  if (doc.expires_at - doc.issued_at > p.catalogue_max_validity_s) return { ok: false, reason: 'validity_too_long' };\n", ""]] },
  { id: "ca16b", description: "thirty days exactly is too long", file: R, edits: [["doc.expires_at - doc.issued_at > p.catalogue_max_validity_s", "doc.expires_at - doc.issued_at >= p.catalogue_max_validity_s"]] },
  { id: "ca17", description: "a catalogue of another shape is accepted", file: R, edits: [["if (!doc || typeof doc !== 'object' || !Array.isArray(doc.endpoints)) return { ok: false, reason: 'malformed' };", ""]] },
  // the genesis key of an invitation (Issue #103)
  { id: "gv1", description: "an invitation's genesis key is ignored by the catalogue check", file: R, edits: [["invitation.genesis_key ? doc.genesis_key !== invitation.genesis_key :", "false ? doc.genesis_key !== invitation.genesis_key :"]] },
  { id: "gv2", description: "a catalogue is accepted whatever its genesis key when the invitation names one", file: R, edits: [["invitation.genesis_key ? doc.genesis_key !== invitation.genesis_key :", "invitation.genesis_key ? false :"]] },
  { id: "gv3", description: "a given id is refused even when the invitation names the genesis key", file: R, edits: [["if (invitation.genesis_key ? doc.genesis_key !== invitation.genesis_key : deploymentIdOf(doc.genesis_key) !== doc.deployment_id) return", "if ((invitation.genesis_key && doc.genesis_key !== invitation.genesis_key) || deploymentIdOf(doc.genesis_key) !== doc.deployment_id) return"]] },
  { id: "gv3b", description: "the invitation's genesis key is compared with the root key, not the genesis key", file: R, edits: [["doc.genesis_key !== invitation.genesis_key :", "doc.root_key !== invitation.genesis_key :"]] },
  { id: "gv4", description: "a repeated genesis key is accepted", file: R, edits: [["for (const k of ['d', 'o', 'i', 'g']) if (", "for (const k of ['d', 'o', 'i']) if ("]] },
  { id: "gv5", description: "any genesis key text is accepted", file: R, edits: [["if (genesisKey === null || !PUBLIC_KEY_PATTERN.test(genesisKey)) return refuseInvitation('bad_field');", "if (genesisKey === null) return refuseInvitation('bad_field');"]] },
  { id: "gv5b", description: "a genesis key may be any base64url length", file: R, edits: [["export const PUBLIC_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;", "export const PUBLIC_KEY_PATTERN = /^[A-Za-z0-9_-]{22,86}$/;"]] },
  { id: "gv5c", description: "a genesis key may carry padding", file: R, edits: [["export const PUBLIC_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;", "export const PUBLIC_KEY_PATTERN = /^[A-Za-z0-9_-]{43}=*$/;"]] },
  { id: "gv6", description: "the genesis key is not carried into the result", file: R, edits: [["invite_token: token, genesis_key: genesisKey };", "invite_token: token, genesis_key: null };"]] },
  { id: "gv7", description: "the genesis key is checked before the bootstrap origin", file: R, edits: [["  let genesisKey = null;\n  if (seen.g) {\n    genesisKey = decode(seen.g[0]);\n    if (genesisKey === null || !PUBLIC_KEY_PATTERN.test(genesisKey)) return refuseInvitation('bad_field');\n  }\n", ""], ["  if (!seen.o) return refuseInvitation('missing_field');", "  let genesisKey = null;\n  if (seen.g) {\n    genesisKey = decode(seen.g[0]);\n    if (genesisKey === null || !PUBLIC_KEY_PATTERN.test(genesisKey)) return refuseInvitation('bad_field');\n  }\n  if (!seen.o) return refuseInvitation('missing_field');"]] },
  { id: "gv8", description: "the world derives every Deployment id from its genesis key, a given id included", file: R, edits: [["dep.id ?? deploymentIdOf(pub(dep.genesis_key))", "deploymentIdOf(pub(dep.genesis_key))"]] },
  { id: "gv9", description: "the client enrols without the genesis key of its invitation", file: R, edits: [["genesis_key: invitation_genesis ? pub(invitation_genesis) : null", "genesis_key: null"]] },
  // the route check
  { id: "rt1", description: "an internal route is requested", file: R, edits: [["  return ROUTES.some((r) => path.startsWith(r)) ? { ok: true } : { ok: false, reason: 'route_not_allowed' };", "  return { ok: true };"]] },
  { id: "rt2", description: "a doubled slash is requested", file: R, edits: [[" || path.startsWith('//')) return", " ) return"]] },
  { id: "rt3", description: "a dot segment is requested", file: R, edits: [["(^|\\/)\\.\\.?(\\/|$)|", ""]] },
  { id: "rt4", description: "an encoded dot is requested", file: R, edits: [["|%2e|%2f|%5c|", "|%2f|%5c|"]] },
  { id: "rt4b", description: "an encoded slash is requested", file: R, edits: [["|%2e|%2f|%5c|", "|%2e|%5c|"]] },
  { id: "rt4c", description: "an encoded backslash is requested", file: R, edits: [["|%2e|%2f|%5c|", "|%2e|%2f|"]] },
  { id: "rt5", description: "a backslash is requested", file: R, edits: [["%5c|\\\\/i.test(path)", "%5c/i.test(path)"]] },
  { id: "rt6", description: "a path that is not a path is requested", file: R, edits: [["typeof path !== 'string' || !path.startsWith('/') ||", ""]] },
  { id: "rt7", description: "a prefix is matched without its closing slash", file: R, edits: [["export const ROUTES = ['/api/reader/v1/',", "export const ROUTES = ['/api/reader/v1',"]] },
  { id: "rt8", description: "a case-sensitive encoded dot is requested", file: R, edits: [["%5c|\\\\/i.test(path)", "%5c|\\\\/.test(path)"]] },
  // the identity proof
  { id: "id1", description: "an answer for another Deployment is accepted", file: R, edits: [["    if (b.deployment_id !== this.persist.pinned.deployment_id) return { ok: false, reason: 'deployment_mismatch' };\n", ""]] },
  { id: "id2", description: "an answer for another instance is accepted", file: R, edits: [["    if (b.instance_id !== e.instance) return { ok: false, reason: 'instance_mismatch' };\n", ""]] },
  { id: "id3", description: "an answer for another host is accepted", file: R, edits: [["    if (b.host !== hostOf(e.origin)) return { ok: false, reason: 'host_mismatch' };\n", ""]] },
  { id: "id4", description: "an answer to another challenge is accepted", file: R, edits: [["    if (b.nonce !== nonce) return { ok: false, reason: 'nonce_mismatch' };\n", ""]] },
  { id: "id5", description: "an answer with any signature is accepted", file: R, edits: [["    if (!verifySig(e.instance_key, strip(b), b.signature)) return { ok: false, reason: 'bad_signature' };\n", ""]] },
  { id: "id6", description: "the identity is not proven at all", file: R, edits: [["    if (!v.ok) return this.refuse(e, v.reason);\n", ""]] },
  { id: "id7", description: "a refusal is not recorded", file: R, edits: [["    this.refused[e.id] = reason;\n", ""]] },
  { id: "id8", description: "a refusal is never cleared", file: R, edits: [["    delete this.refused[e.id];\n", ""]] },
  { id: "id9", description: "a refused endpoint stays a candidate", file: R, edits: [["    e.status = 'refused'; e.fails = 0; e.oks = 0; e.upSince = null;", "    e.fails = 0; e.oks = 0; e.upSince = null;"]] },
  { id: "id10", description: "a pinned endpoint is accepted for any key", file: R, edits: [["e.tls?.mode === 'pinned_spki' && !e.tls.pins.includes(w.presentedPin(e.id))) return this.refuse(e, 'pin_mismatch');", "e.tls?.mode === 'pinned_spki' && false) return this.refuse(e, 'pin_mismatch');"]] },
  { id: "id14", description: "the challenge is the same every time", file: R, edits: [["const nonce = `n${w.now}-${e.id}`;", "const nonce = `n-${e.id}`;"]] },
  // sessions and the exchange
  { id: "ex1", description: "a grant of an unknown issuer is accepted", file: R, edits: [["    if (!issuer) return { status: 403, code: 'unknown_issuer' };\n", "    if (!issuer) {};\n"]] },
  { id: "ex2", description: "a grant of another Deployment is accepted", file: R, edits: [["    if (issuer.deployment !== inst.deployment || g.deployment_id !== this.deploymentIdOf(inst.deployment)) return { status: 403, code: 'foreign_deployment' };\n", ""]] },
  { id: "ex2b", description: "a grant naming another Deployment is accepted", file: R, edits: [[" || g.deployment_id !== this.deploymentIdOf(inst.deployment)) return {", " ) return {"]] },
  { id: "ex3", description: "a grant with any signature is accepted", file: R, edits: [["    if (!verifySig(pub(issuer.key), strip(g), g.signature)) return { status: 403, code: 'bad_signature' };\n", ""]] },
  { id: "ex4", description: "a grant for another audience is accepted", file: R, edits: [["    if (g.aud !== inst.name) return { status: 403, code: 'wrong_audience' };\n", ""]] },
  { id: "ex5", description: "an expired grant is accepted", file: R, edits: [["    if (this.now >= g.exp) return { status: 403, code: 'grant_expired' };\n", ""]] },
  { id: "ex5b", description: "a grant is valid up to and including its expiry second", file: R, edits: [["this.now >= g.exp) return", "this.now > g.exp) return"]] },
  { id: "ex6", description: "a grant is accepted more than once", file: R, edits: [["    if (inst.jtis.has(g.jti)) return { status: 403, code: 'grant_replayed' };\n", ""]] },
  { id: "ex6b", description: "a grant is not remembered", file: R, edits: [["    inst.jtis.add(g.jti);\n", ""]] },
  { id: "ex7", description: "a stale instance accepts a grant", file: R, edits: [["    if (this.authzAge(inst) > this.stale_limit) return { status: 403, code: 'authorization_stale' };\n    if (inst.disabled.has(g.user))", "    if (inst.disabled.has(g.user))"]] },
  { id: "ex8", description: "a grant for a user the audience disabled is accepted", file: R, edits: [["    if (inst.disabled.has(g.user)) return { status: 403, code: 'user_not_authorized' };\n", ""]] },
  { id: "ex9", description: "an exchanged session outlives its source", file: R, edits: [["const expires = Math.min(g.session_exp, this.now + PARAMS.exchanged_session_max_s);", "const expires = this.now + PARAMS.exchanged_session_max_s;"]] },
  { id: "ex10", description: "an exchanged session has no limit of its own", file: R, edits: [["const expires = Math.min(g.session_exp, this.now + PARAMS.exchanged_session_max_s);", "const expires = g.session_exp;"]] },
  { id: "ex11", description: "a stale instance issues a grant", file: R, edits: [["      if (this.authzAge(inst) > this.stale_limit) return { status: 403, code: 'authorization_stale' };\n      const body", "      const body"]] },
  { id: "ex12", description: "a stale instance accepts a send on an exchanged session", file: R, edits: [["      if (s.via === 'exchange' && this.authzAge(inst) > this.stale_limit) return { status: 403, code: 'authorization_stale' };\n", ""]] },
  { id: "ex12b", description: "a stale instance refuses a send on its own session", file: R, edits: [["if (s.via === 'exchange' && this.authzAge(inst) > this.stale_limit)", "if (this.authzAge(inst) > this.stale_limit)"]] },
  { id: "ex13", description: "an instance with no peers can be stale", file: R, edits: [["authzAge(i) { return this.peersOf(i) && this.partitioned ? this.now - i.lastConverge : 0; }", "authzAge(i) { return this.partitioned ? this.now - i.lastConverge : 0; }"]] },
  { id: "ex14", description: "the staleness limit is 3601 seconds", file: R, edits: [["stale_authz_s: 3600,", "stale_authz_s: 3601,"]] },
  { id: "ex15", description: "the grant lives 61 seconds", file: R, edits: [["  exchange_ttl_s: 60,", "  exchange_ttl_s: 61,"]] },
  { id: "ex16", description: "a disabled user keeps a session", file: R, edits: [[" || inst.disabled.has(s.user)) return { status: 401, code: 'unauthenticated' };", ") return { status: 401, code: 'unauthenticated' };"]] },
  { id: "ex17", description: "an expired session is accepted", file: R, edits: [["if (!s || s.expires <= this.now ||", "if (!s ||"]] },
  { id: "ex18", description: "a disabled user signs in", file: R, edits: [["    if (inst.disabled.has(user)) return { status: 403, code: 'user_not_authorized' };\n    const sid", "    const sid"]] },
  { id: "ex19", description: "a disabled user spreads only to its own instance", file: R, edits: [["for (const a of all) for (const b of all) if (a.deployment === b.deployment) for (const u of a.disabled) b.disabled.add(u);", ""]] },
  { id: "ex20", description: "a convergence does not reset the authorization age", file: R, edits: [["    for (const i of all) i.lastConverge = this.now;\n", ""]] },
  { id: "ex21", description: "the exchanged session lasts 13 hours", file: R, edits: [["  exchanged_session_max_s: 43200,", "  exchanged_session_max_s: 46800,"]] },
  { id: "ex22", description: "a client does not exchange for the other endpoints", file: R, edits: [["    this.standingSet();\n", ""]] },
  { id: "ex23", description: "a web client exchanges silently", file: R, edits: [["    if (this.kind !== 'native' || !this.active || this.state !== 'connected') return;", "    if (!this.active || this.state !== 'connected') return;"]] },
  { id: "ex25", description: "the client does not exchange again once a session ends", file: R, edits: [["      if (s && s.expires - this.now > this.p.session_refresh_before_s) continue;", "      if (s) continue;"]] },
  { id: "ex26", description: "a failed exchange is retried every second", file: R, edits: [["    if (!ok) e.exchangeNext = this.now + this.p.exchange_retry_s;\n", ""]] },
  { id: "ex27", description: "a session found rejected is kept", file: R, edits: [["    if (r.status === 401) delete this.persist.sessions[e.id];\n  }\n\n  verifyIdentity", "  }\n\n  verifyIdentity"]] },
  { id: "ex28", description: "a session of a non-active endpoint is not checked after the probes", file: R, edits: [["    for (const e of this.probedUp) if (e.id !== this.active && this.hasSession(e)) this.validateSession(e);\n", ""]] },
  { id: "ex29", description: "a session id is sent to every endpoint", file: R, edits: [["let r = this.world.serve(e.id, this.reach, { op: 'stream', sid: s.sid, cursor });", "let r = this.world.serve(e.id, this.reach, { op: 'stream', sid: Object.values(this.persist.sessions)[0].sid, cursor });"]] },
  { id: "ex30", description: "a client signs out of the active endpoint only", file: R, edits: [["    for (const [epId, s] of Object.entries(this.persist.sessions)) {\n      const r", "    for (const [epId, s] of Object.entries(this.persist.sessions).slice(0, 1)) {\n      const r"]] },
  { id: "ex31", description: "an unreachable endpoint is not queued for revocation", file: R, edits: [["else this.persist.pendingRevoke.push(epId);", "else void 0;"]] },
  { id: "ex32", description: "a queued revocation is never retried", file: R, edits: [["    this.retryRevokes();\n", ""]] },
  { id: "ex33", description: "a queued revocation is retried but kept", file: R, edits: [["if (r.status === 204 || r.status === 401) this.persist.pendingRevoke", "if (false) this.persist.pendingRevoke"]] },
  { id: "ex34", description: "a sign-out leaves the sessions", file: R, edits: [["    this.persist.sessions = {};\n    this.state = 'needs_signin';", "    this.state = 'needs_signin';"]] },
  { id: "ex35", description: "the server keeps a session after sign-out", file: R, edits: [["if (req.op === 'logout') { inst.sessions.delete(req.sid); return { status: 204 }; }", "if (req.op === 'logout') { return { status: 204 }; }"]] },
  { id: "ex36", description: "a catalogue-dropped endpoint keeps its session", file: R, edits: [["        delete this.persist.sessions[id];\n        if (this.active === id)", "        if (this.active === id)"]] },
  { id: "ex37", description: "a catalogue-dropped active endpoint stays active", file: R, edits: [["        if (this.active === id) { this.active = null; this.state = 'probing'; }\n", ""]] },
  { id: "ex38", description: "a revoked instance is adopted", file: R, edits: [["      if (revoked.has(e.instance_id)) continue;\n", ""]] },
  { id: "ex40", description: "a 401 on the stream is ignored", file: R, edits: [["    if (r.status === 401) { delete this.persist.sessions[e.id]; this.state = 'needs_signin'; return; }\n", ""]] },
  // the choice
  { id: "sl1", description: "the cloud comes before the local endpoint", file: R, edits: [["const KIND_RANK = { local: 0, cloud: 1, proxy: 2 };", "const KIND_RANK = { local: 1, cloud: 0, proxy: 2 };"]] },
  { id: "sl1b", description: "the Proxy comes before the cloud", file: R, edits: [["const KIND_RANK = { local: 0, cloud: 1, proxy: 2 };", "const KIND_RANK = { local: 0, cloud: 2, proxy: 1 };"]] },
  { id: "sl2", description: "a degraded endpoint keeps its rank", file: R, edits: [["(this.degraded(a) - this.degraded(b)) || ", ""]] },
  { id: "sl2b", description: "a healthy endpoint is demoted", file: R, edits: [["(this.degraded(a) - this.degraded(b))", "(this.degraded(b) - this.degraded(a))"]] },
  { id: "sl3", description: "sessions do not limit the candidates", file: R, edits: [["    const pool = sessioned.length ? sessioned : es;", "    const pool = es;"]] },
  { id: "sl4", description: "the lower round trip does not matter", file: R, edits: [["(a.rtt - b.rtt) || ", ""]] },
  { id: "sl4b", description: "the higher round trip is preferred", file: R, edits: [["(a.rtt - b.rtt)", "(b.rtt - a.rtt)"]] },
  { id: "sl5", description: "the client does not stay among equals", file: R, edits: [["(a.id === this.active ? -1 : b.id === this.active ? 1 : 0) || ", ""]] },
  { id: "sl6", description: "a down endpoint is a candidate", file: R, edits: [["filter((e) => e.status === 'up')", "filter((e) => e.status !== 'refused')"]] },
  { id: "sl7", description: "the degraded limit is 70 percent", file: R, edits: [["  degraded_below: 0.8,", "  degraded_below: 0.7,"]] },
  { id: "sl7b", description: "the degraded limit is 90 percent", file: R, edits: [["  degraded_below: 0.8,", "  degraded_below: 0.9,"]] },
  { id: "sl8", description: "availability counts from the first probe", file: R, edits: [["e.window.length < this.p.window_min ? 1 :", "false ? 1 :"]] },
  { id: "sl9", description: "the window is 10 probes", file: R, edits: [["  window: 20,", "  window: 10,"]] },
  { id: "sl10", description: "a probe answer is not recorded in the window", file: R, edits: [["    e.window.push(1); if (e.window.length > this.p.window) e.window.shift();\n", ""]] },
  { id: "sl10b", description: "a failed probe is not recorded in the window", file: R, edits: [["    e.window.push(0); if (e.window.length > this.p.window) e.window.shift();\n", ""]] },
  { id: "sl11", description: "a down endpoint with no endpoint left stays active", file: R, edits: [["    if (!el.length) { if (!this.active) {", "    if (!el.length) { if (this.active === 'never') {"]] },
  { id: "sl12", description: "probing is as often when none is up", file: R, edits: [["this.p.probe_interval_s * 2 ** (this.allDownRounds ?? 0))", "this.p.probe_interval_s)"]] },
  { id: "sl12b", description: "probing slows without a bound", file: R, edits: [["Math.min(this.p.probe_backoff_max_s, this.p.probe_interval_s * 2 ** (this.allDownRounds ?? 0))", "this.p.probe_interval_s * 2 ** (this.allDownRounds ?? 0)"]] },
  { id: "sl12c", description: "probing never speeds up again", file: R, edits: [["some((e) => e.status === 'up') ? 0 : (this.allDownRounds ?? 0) + 1;", "some((e) => e.status === 'up') ? (this.allDownRounds ?? 0) : (this.allDownRounds ?? 0) + 1;"]] },
  { id: "sl13", description: "a network change does not probe at once", file: R, edits: [["  roam(reach) {\n    this.reach = [...reach];\n    for (const e of Object.values(this.eps)) e.next = this.now;\n  }", "  roam(reach) {\n    this.reach = [...reach];\n  }"]] },
  { id: "sl14", description: "a network change resets the hold-down", file: R, edits: [["    this.reach = [...reach];\n    for (const e of Object.values(this.eps)) e.next = this.now;", "    this.reach = [...reach];\n    for (const e of Object.values(this.eps)) { e.next = this.now; e.upSince = null; }"]] },
  { id: "sl15", description: "a return to none-reachable is not a recovery", file: R, edits: [["const kind = !this.picked ? 'initial' : this.hadNone ? 'recover' : 'failover';", "const kind = !this.picked ? 'initial' : 'failover';"]] },
  { id: "sl16", description: "the first choice of a restarted client is a failover", file: R, edits: [["    this.picked = false;\n    this.hadNone = false;", "    this.hadNone = false;"]] },
  { id: "sl17", description: "the client does not say no endpoint", file: R, edits: [["this.state = this.state === 'not_enrolled' ? this.state : 'no_endpoint';", "this.state = 'probing';"]] },
  // switching
  { id: "sw1", description: "a refused connection is not noticed", file: R, edits: [["    if (this.world.path(e.id, this.reach).err === 'refused') this.failHard(e);\n", ""]] },
  { id: "sw3", description: "an endpoint is down after one failed probe", file: R, edits: [["  down_after: 3,", "  down_after: 1,"]] },
  { id: "sw3b", description: "an endpoint is down after four failed probes", file: R, edits: [["  down_after: 3,", "  down_after: 4,"]] },
  { id: "sw3c", description: "a failed probe does not count", file: R, edits: [["    e.fails += 1; e.oks = 0;", "    e.oks = 0;"]] },
  { id: "sw3d", description: "a failed probe of the active endpoint does not fail over", file: R, edits: [["if (this.active === e.id) this.lose(e); }\n    if (e.status === 'unknown'", "}\n    if (e.status === 'unknown'"]] },
  { id: "sw3e", description: "a refused endpoint becomes down at a failed probe", file: R, edits: [["    if (e.status === 'refused') return;\n", ""]] },
  { id: "sw4", description: "a return needs no hold-down on the endpoint left", file: R, edits: [["      if (this.now - this.activeSince < this.holdFor(t)) continue;\n", ""]] },
  { id: "sw4b", description: "a return needs no hold-down on the better endpoint", file: R, edits: [["t.upSince === null || this.now - t.upSince < this.holdFor(t) || t.oks < this.p.up_after", "t.upSince === null || t.oks < this.p.up_after"]] },
  { id: "sw4c", description: "a return needs no run of answers", file: R, edits: [[" || t.oks < this.p.up_after) continue;", ") continue;"]] },
  { id: "sw4d", description: "a return needs two answers", file: R, edits: [["  up_after: 3,", "  up_after: 2,"]] },
  { id: "sw4e", description: "the hold-down is 59 seconds", file: R, edits: [["  hold_down_s: 60,", "  hold_down_s: 59,"]] },
  { id: "sw4f", description: "the hold-down is 61 seconds", file: R, edits: [["  hold_down_s: 60,", "  hold_down_s: 61,"]] },
  { id: "sw4g", description: "the hold-down is one second short", file: R, edits: [["this.now - t.upSince < this.holdFor(t)", "this.now - t.upSince < this.holdFor(t) - 1"]] },
  { id: "sw5", description: "the hold-down does not grow", file: R, edits: [["this.p.hold_down_s * 2 ** (this.unstable[e.id] ?? 0)", "this.p.hold_down_s"]] },
  { id: "sw5b", description: "the hold-down grows without a bound", file: R, edits: [["Math.min(this.p.hold_down_max_s, this.p.hold_down_s * 2 ** (this.unstable[e.id] ?? 0))", "this.p.hold_down_s * 2 ** (this.unstable[e.id] ?? 0)"]] },
  { id: "sw5c", description: "the hold-down bound is 1000", file: R, edits: [["  hold_down_max_s: 900,", "  hold_down_max_s: 1000,"]] },
  { id: "sw5d", description: "a loss is never counted", file: R, edits: [["    if (this.now - this.activeSince < this.p.early_failure_s) this.unstable[e.id] = (this.unstable[e.id] ?? 0) + 1;\n", ""]] },
  { id: "sw5e", description: "a loss after a long stay is counted", file: R, edits: [["if (this.now - this.activeSince < this.p.early_failure_s) this.unstable", "if (true) this.unstable"]] },
  { id: "sw5f", description: "a stay of 299 seconds is not an early failure", file: R, edits: [["this.now - this.activeSince < this.p.early_failure_s", "this.now - this.activeSince < this.p.early_failure_s - 1"]] },
  { id: "sw6", description: "the growth never resets", file: R, edits: [["    if (this.active && this.now - this.activeSince >= this.p.stable_reset_s) this.unstable[this.active] = 0;\n", ""]] },
  { id: "sw6b", description: "the growth resets after 599 seconds", file: R, edits: [["  stable_reset_s: 600,", "  stable_reset_s: 599,"]] },
  { id: "sw6c", description: "the growth resets after 601 seconds", file: R, edits: [["  stable_reset_s: 600,", "  stable_reset_s: 601,"]] },
  { id: "sw7", description: "a return happens with a send in flight", file: R, edits: [["      if (this.attemptsPosting()) continue;\n", ""]] },
  { id: "sw8", description: "a failover waits for a send in flight", file: R, edits: [["    if (here < 0) { this.lose(cur); this.switchTo(ranked[0], 'failover'); return; }", "    if (here < 0) { if (this.attemptsPosting()) return; this.lose(cur); this.switchTo(ranked[0], 'failover'); return; }"]] },
  { id: "sw9", description: "a lost connection leaves a send in flight", file: R, edits: [["    for (const at of Object.values(this.persist.attempts)) if (at.state === 'posting') at.state = 'ambiguous';\n    this.active = null;", "    this.active = null;"]] },
  { id: "sw11", description: "a better endpoint is returned to only once", file: R, edits: [["    for (const t of ranked.slice(0, here)) {", "    for (const t of ranked.slice(0, Math.min(here, 0))) {"]] },
  { id: "sw12", description: "a failing non-active endpoint disturbs the connection", file: R, edits: [["    if (this.active) this.watchActive();", "    if (this.active) this.watchActive();\n    if (Object.values(this.eps).some((e) => e.status === 'down' && e.id !== this.active)) this.active = null;"]] },
  { id: "sw13", description: "a restarted client forgets its drafts", file: R, edits: [["  restart() { this.boot(); }", "  restart() { this.persist.drafts = {}; this.boot(); }"]] },
  { id: "sw13b", description: "a restarted client forgets its attempts", file: R, edits: [["  restart() { this.boot(); }", "  restart() { this.persist.attempts = {}; this.boot(); }"]] },
  { id: "sw13c", description: "a restarted client forgets its sessions", file: R, edits: [["  restart() { this.boot(); }", "  restart() { this.persist.sessions = {}; this.boot(); }"]] },
  { id: "sw13d", description: "a restarted client forgets its cursors", file: R, edits: [["  restart() { this.boot(); }", "  restart() { this.persist.cursors = {}; this.boot(); }"]] },
  { id: "sw15", description: "the probe interval is 16 seconds", file: R, edits: [["  probe_interval_s: 15,", "  probe_interval_s: 16,"]] },
  { id: "sw16", description: "a catalogue dead for good is still used", file: R, edits: [["    if (!this.cat || this.catalogueState() === 'dead') return;\n", ""]] },
  { id: "sw17", description: "a stale catalogue is not used", file: R, edits: [["    if (this.now < this.cat.expires_at) return 'valid';\n    return this.now < this.cat.expires_at + this.p.catalogue_grace_s ? 'stale' : 'dead';", "    if (this.now < this.cat.expires_at) return 'valid';\n    return 'dead';"]] },
  { id: "sw17b", description: "the grace is 89 days", file: R, edits: [["  catalogue_grace_s: 7776000,", "  catalogue_grace_s: 7689600,"]] },
  { id: "sw19", description: "a refused refresh is adopted", file: R, edits: [["    if (!c.ok) { this.errors.catalogue = c.reason; return; }\n", ""]] },
  { id: "sw19b", description: "a refused refresh is not reported", file: R, edits: [["    if (!c.ok) { this.errors.catalogue = c.reason; return; }", "    if (!c.ok) { return; }"]] },
  { id: "sw19c", description: "a good refresh keeps the old error", file: R, edits: [["    delete this.errors.catalogue;\n", ""]] },
  { id: "sw19d", description: "a refresh is taken from an endpoint that is not up", file: R, edits: [["const src = Object.values(this.eps).find((e) => e.status === 'up');", "const src = Object.values(this.eps)[0];"]] },
  { id: "sw20", description: "a rotated root is not remembered", file: R, edits: [["    pin.root_key = r.doc.root_key;\n", ""]] },
  { id: "sw21", description: "an accepted version is not remembered", file: R, edits: [["    pin.version = r.doc.version;\n", ""]] },
  { id: "sw22", description: "the first choice is not a switch", file: R, edits: [["    this.log.push(`${kind}:${e.id}`);\n", ""]] },
  // events
  { id: "ev1", description: "a cursor is sent to another instance", file: R, edits: [["const cursor = this.persist.cursors[e.instance] ?? null;", "const cursor = Object.values(this.persist.cursors)[0] ?? null;"]] },
  { id: "ev1b", description: "a cursor is not kept per instance", file: R, edits: [["    if (r.status === 200 && r.snapshot) this.persist.cursors[e.instance] = r.latest ?? '@start';", "    if (r.status === 200 && r.snapshot) this.persist.cursors['shared'] = r.latest ?? '@start';"]] },
  { id: "ev2", description: "an expired cursor is not resynchronised", file: R, edits: [["    if (r.status === 410) { this.stream.resync = true; r = this.world.serve(e.id, this.reach, { op: 'stream', sid: s.sid, cursor: null }); }\n", ""]] },
  { id: "ev3", description: "the server accepts any cursor", file: R, edits: [["      if (!valid) return { status: 410, code: 'cursor_expired' };\n", ""]] },
  { id: "ev4", description: "the server keeps ten events", file: R, edits: [["  event_retain: 5,", "  event_retain: 50,"]] },
  { id: "ev5", description: "a stream opens without a snapshot", file: R, edits: [["      if (req.cursor === null || req.cursor === undefined) { inst.snapshots += 1; return", "      if (req.cursor === null || req.cursor === undefined) { return"]] },
  { id: "ev6", description: "a snapshot is taken on every poll", file: R, edits: [["    const cur = this.persist.cursors[e.instance];\n    if (cur === undefined) return;", "    const cur = undefined;"]] },
  { id: "ev7", description: "a new instance is merged by id whatever its scope", file: R, edits: [["e.id_scope === 'deployment' ? 'merge_by_id' : 'unproven'", "'merge_by_id'"]] },
  { id: "ev7b", description: "a new instance is never merged by id", file: R, edits: [["e.id_scope === 'deployment' ? 'merge_by_id' : 'unproven'", "'unproven'"]] },
  { id: "ev8", description: "the cache is carried to the next origin of the same instance as foreign", file: R, edits: [["if (this.cacheInstance && this.cacheInstance !== e.instance) this.cache", "if (this.cacheInstance) this.cache"]] },
  { id: "ev9", description: "events of the stream are not followed", file: R, edits: [["    if (r.status === 200) for (const ev of r.events) this.persist.cursors[e.instance] = ev;\n  }\n\n  // ---- ticks", "  }\n\n  // ---- ticks"]] },
  { id: "ev10", description: "the id scope is not read from the answer", file: R, edits: [["e.authz_age_s = r.body.authz_age_s; e.id_scope = r.body.id_scope;", "e.authz_age_s = r.body.authz_age_s; e.id_scope = 'deployment';"]] },
  // commands
  { id: "cm1", description: "a send is made with no draft", file: R, edits: [["    if (!this.persist.drafts[draftId]) return { posted: false, reason: 'no_draft' };\n", ""]] },
  { id: "cm3", description: "a send is made while a sign-in is needed", file: R, edits: [["    if (this.state !== 'connected') return { posted: false, reason: this.state };\n", ""]] },
  { id: "cm4", description: "an attempt is not bound to its instance", file: R, edits: [["const at = { draft: draftId, state: 'posting', instance: e.instance,", "const at = { draft: draftId, state: 'posting', instance: 'any',"]] },
  { id: "cm5", description: "an ambiguous attempt is posted again to the next instance", file: R, edits: [["if (e && e.instance === at.instance && this.state === 'connected') { at.endpoint = e.id; this.post(id); }", "if (e && this.state === 'connected') { at.endpoint = e.id; this.post(id); }"]] },
  { id: "cm6", description: "an ambiguous attempt is posted again without bound", file: R, edits: [["    const outcome = at.outcomes.shift() ?? 'lost_request';\n    const r", "    at.reposts = [2, 4, 8, 16, 32];\n    const outcome = at.outcomes.shift() ?? 'lost_request';\n    const r"]] },
  { id: "cm7", description: "an ambiguous attempt is never posted again", file: R, edits: [["at.state = 'ambiguous'; at.nextRepost = at.reposts.length ? this.now + at.reposts.shift() : null;\n    return { posted: true, state: 'ambiguous' };", "at.state = 'ambiguous'; at.nextRepost = null;\n    return { posted: true, state: 'ambiguous' };"]] },
  { id: "cm7b", description: "a repost is made at once", file: R, edits: [["  repost_delays_s: [2, 4],", "  repost_delays_s: [0, 4],"]] },
  { id: "cm7c", description: "the repost delays are 3 and 5 seconds", file: R, edits: [["  repost_delays_s: [2, 4],", "  repost_delays_s: [3, 5],"]] },
  { id: "cm8", description: "a refusal is taken for an ambiguity", file: R, edits: [["{ at.state = 'rejected'; at.code = r.code; return", "{ at.state = 'ambiguous'; at.code = r.code; return"]] },
  { id: "cm9", description: "an answer is lost and the attempt is taken for accepted", file: R, edits: [["    at.state = 'ambiguous'; at.nextRepost = at.reposts.length ? this.now + at.reposts.shift() : null;\n    return { posted: true, state: 'ambiguous' };", "    at.state = 'accepted';\n    return { posted: true, state: 'accepted' };"]] },
  { id: "cm10", description: "a send in flight never times out", file: R, edits: [["if (at.state === 'posting' && at.deadline && this.now >= at.deadline) {", "if (false) {"]] },
  { id: "cm10b", description: "a send times out at once", file: R, edits: [["at.deadline = this.now + this.p.send_timeout_s;", "at.deadline = this.now;"]] },
  { id: "cm11", description: "a check posts to any endpoint", file: R, edits: [["const e = Object.values(this.eps).find((x) => x.instance === at.instance && x.status === 'up' && this.hasSession(x));", "const e = Object.values(this.eps).find((x) => x.status === 'up' && this.hasSession(x));"]] },
  { id: "cm12", description: "a check posts with no session", file: R, edits: [[" && x.status === 'up' && this.hasSession(x));\n    if (!e) return { rechecked: false, reason: 'instance_unreachable' };", " && x.status === 'up');\n    if (!e) return { rechecked: false, reason: 'instance_unreachable' };"]] },
  { id: "cm13", description: "a check of an attempt that is not ambiguous is made", file: R, edits: [["    if (!at || at.state !== 'ambiguous') return { rechecked: false, reason: 'not_ambiguous' };\n", ""]] },
  { id: "cm14", description: "a new attempt is made without the old one", file: R, edits: [["    const old = this.persist.attempts[replaces];\n    if (!old) return { posted: false, reason: 'no_such_attempt' };\n", ""]] },
  { id: "cm15", description: "a new attempt does not name the old one", file: R, edits: [["    if (r.posted) this.persist.attempts[id].replaces = replaces;\n", ""]] },
  { id: "cm16", description: "the instance executes a repost again", file: R, edits: [["      inst.executions[req.attempt] = 1;\n      if (o === 'lost_response'", "      inst.executions[req.attempt] = (inst.executions[req.attempt] ?? 0) + 1;\n      if (o === 'lost_response'"]] },
  { id: "cm17", description: "the instance counts a request that did not arrive", file: R, edits: [["      if (o !== 'lost_request') inst.posts[req.attempt] = (inst.posts[req.attempt] ?? 0) + 1;", "      inst.posts[req.attempt] = (inst.posts[req.attempt] ?? 0) + 1;"]] },
  { id: "cm18", description: "a draft is dropped at a switch", file: R, edits: [["    const prev = this.lastActive;", "    const prev = this.lastActive;\n    this.persist.drafts = {};"]] },
  { id: "cm19", description: "a send goes to two endpoints", file: R, edits: [["    const r = this.world.serve(e.id, this.reach, { op: 'send', sid: this.persist.sessions[e.id]?.sid, attempt: id, outcome });", "    for (const o of Object.values(this.eps)) if (o.id !== e.id && this.hasSession(o)) this.world.serve(o.id, this.reach, { op: 'send', sid: this.persist.sessions[o.id].sid, attempt: id, outcome });\n    const r = this.world.serve(e.id, this.reach, { op: 'send', sid: this.persist.sessions[e.id]?.sid, attempt: id, outcome });"]] },
  { id: "cm20", description: "an ambiguous attempt is handed over as accepted", file: R, edits: [["attempts: Object.fromEntries(Object.entries(this.persist.attempts).map(([k, a]) => [k, { state: a.state, instance: a.instance }]))", "attempts: Object.fromEntries(Object.entries(this.persist.attempts).map(([k, a]) => [k, { state: a.state === 'ambiguous' ? 'accepted' : a.state, instance: a.instance }]))"]] },
  { id: "cm21", description: "a handoff loses the drafts", file: R, edits: [["drafts: Object.entries(this.persist.drafts).map(([id, d]) => ({ id, text: d.text })),", "drafts: [],"]] },
  { id: "cm22", description: "a web client does not navigate", file: R, edits: [["      this.navigations.push(`${prev}>${e.id}`);\n", ""]] },
  { id: "cm23", description: "a native client navigates", file: R, edits: [["if (this.kind === 'web' && prev && prev !== e.id) {", "if (prev && prev !== e.id) {"]] },
  // the world
  { id: "wd1", description: "a relayed identity answer carries the relaying host", file: R, edits: [["source = { instance: oi, host: hostOf(o.origin), key: oi.key, deployment: oi.deployment }; }", "source = { instance: oi, host: hostOf(ep.origin), key: oi.key, deployment: oi.deployment }; }"]] },
  { id: "wd2", description: "a path in the blackhole mode answers", file: R, edits: [["    if (ep.mode === 'blackhole') return { err: 'timeout' };\n", ""]] },
  { id: "wd3", description: "a refused endpoint answers", file: R, edits: [["    if (ep.mode === 'refused') return { err: 'refused' };\n", ""]] },
  { id: "wd4", description: "an instance that is down answers", file: R, edits: [["    if (!inst.up) return { err: 'refused' };\n", ""]] },
  { id: "wd5", description: "an unreachable endpoint answers", file: R, edits: [["    if (!from.includes(epId)) return { err: 'timeout' };\n", ""]] },
  { id: "wd6", description: "a lossy path loses every probe", file: R, edits: [["if (c === 'f') return { err: 'timeout' }; }", "return { err: 'timeout' }; }"]] },
  { id: "wd7", description: "a replayed answer is fresh", file: R, edits: [["    if (ep.identity?.replay) return { body: this.lastIdentity[epId] ?? ep.identity.replay };\n", ""]] },
  { id: "wd8", description: "a probe sends credentials", file: R, edits: [["    if (req.sid || req.grant) ep.credentialed += 1;", "    ep.credentialed += 1;"]] },
  { id: "wd9", description: "a session id is not recorded", file: R, edits: [["    if (req.sid) ep.sidsSeen.push(req.sid);\n", ""]] },
  { id: "wd10", description: "a jump does not converge peers that are not partitioned", file: R, edits: [["    for (const i of Object.values(this.world.instances)) if (!this.world.partitioned) i.lastConverge = this.world.now;\n", ""]] },
  { id: "wd11", description: "a partition converges at once", file: R, edits: [["    this.now += 1;\n    if (!this.partitioned) for", "    this.now += 1;\n    for"]] },
  // the validator
  { id: "vd1", description: "a step that asserts nothing is accepted", file: V, edits: [["if (!ACTION_ONLY.has(st.do)) errors.push(`${at(i, st)}: a step that asserts nothing`);", ""]] },
  { id: "vd2", description: "a case that ends on no assertion is accepted", file: V, edits: [["if (!c.steps[c.steps.length - 1].expect) errors.push(", "if (false) errors.push("]] },
  { id: "vd3", description: "an uncited rule is accepted", file: V, edits: [["for (const r of ruleIds) if (!cited.has(r) && !unverified.has(r)) fail(", "for (const r of ruleIds) if (false) fail("]] },
  { id: "vd4", description: "a case citing a rule that does not exist is accepted", file: V, edits: [["if (!ruleIds.has(r)) fail(", "if (false) fail("]] },
  { id: "vd5", description: "a case citing a rule marked to verify is accepted", file: V, edits: [["if (unverified.has(r)) fail(", "if (false) fail("]] },
  { id: "vd6", description: "an unasserted catalogue refusal is accepted", file: V, edits: [["if (!asserted.catalogue.has(r)) fail(", "if (false) fail("]] },
  { id: "vd7", description: "an unasserted identity refusal is accepted", file: V, edits: [["if (!asserted.identity.has(r)) fail(", "if (false) fail("]] },
  { id: "vd8", description: "an unasserted grant refusal is accepted", file: V, edits: [["if (!asserted.grant.has(r)) fail(", "if (false) fail("]] },
  { id: "vd9", description: "an unasserted route refusal is accepted", file: V, edits: [["if (!asserted.route.has(r)) fail(", "if (false) fail("]] },
  { id: "vd10", description: "an unasserted switch kind is accepted", file: V, edits: [["if (!asserted.kinds.has(k)) fail(", "if (false) fail("]] },
  { id: "vd11", description: "an unasserted client state is accepted", file: V, edits: [["if (!asserted.states.has(k)) fail(`no case asserts the client state", "if (false) fail(`no case asserts the client state"]] },
  { id: "vd12", description: "an unasserted attempt state is accepted", file: V, edits: [["if (!asserted.attempts.has(k)) fail(", "if (false) fail("]] },
  { id: "vd13", description: "an unasserted catalogue state is accepted", file: V, edits: [["if (s !== 'none' && !asserted.states.has(s)) fail(", "if (false) fail("]] },
  { id: "vd14", description: "a refusal with no control is accepted", file: V, edits: [["if (c.steps.some(isRefusal) && !c.steps.some((s) => s.control) && !c.control_exempt) fail(", "if (false) fail("]] },
  { id: "vd14b", description: "an exemption is not needed", file: V, edits: [["!c.steps.some((s) => s.control) && !c.control_exempt) fail(", "!c.steps.some((s) => s.control) && false) fail("]] },
  { id: "vd15", description: "a control that asserts no acceptance is accepted", file: V, edits: [["if (s.control && !/", "if (false && !/"]] },
  { id: "vd16", description: "a refusal that does not assert no credential left is accepted", file: V, edits: [["&& !('credentialed' in s.expect) &&", "&& false &&"]] },
  { id: "vd17", description: "parameters that differ from the reference are accepted", file: V, edits: [["if (JSON.stringify(profile.parameters) !== JSON.stringify(PARAMS)) fail(", "if (false) fail("]] },
  { id: "vd18", description: "client routes that differ from the reference are accepted", file: V, edits: [["if (JSON.stringify(profile.client_routes) !== JSON.stringify(ROUTES)) fail(", "if (false) fail("]] },
  { id: "vd19", description: "a preference that differs from the reference is accepted", file: V, edits: [["if (JSON.stringify(profile.preference) !== JSON.stringify(Object.keys(KIND_RANK))) fail(", "if (false) fail("]] },
  { id: "vd20", description: "a route outside the client routes is accepted", file: V, edits: [["if (!profile.client_routes.some((p) => r.path.startsWith(p))) fail(", "if (false) fail("]] },
  { id: "vd21", description: "a version the contract does not build on is accepted", file: V, edits: [["if (!carried || !name.startsWith('mecon-')) fail(", "if (false) fail("]] },
  { id: "vd-reader-major", description: "any major of a major-pinned sibling is accepted", file: V, edits: [["ver === majorOf(parse(text).info.version)", "true"]] },
  { id: "vd22", description: "a profile version that is not the reference is accepted", file: V, edits: [["if (profile.version !== CONTRACT_VERSION) fail(", "if (false) fail("]] },
  { id: "vd23", description: "an invalid example that passes its schema is accepted", file: V, edits: [["if (v[k](doc) !== want) fail(", "if (false) fail("]] },
  { id: "vd24", description: "a golden catalogue that is not the reference signature is accepted", file: V, edits: [["if (JSON.stringify(golden) !== JSON.stringify(examples.catalogue)) fail(", "if (false) fail("]] },
  { id: "vd25", description: "a deployment id that is not the genesis key hash is accepted", file: V, edits: [["if (name !== 'cat-forged-id' && name !== 'cat-given-id') fail(", "if (false) fail("]] },
  { id: "vd26", description: "a catalogue endpoint the world lacks is accepted", file: V, edits: [["if (e.origin.startsWith('https://') && !world.endpoints[e.id] && !/^ep-x\\d$/.test(e.id)) fail(", "if (false) fail("]] },
  { id: "vd27", description: "an endpoint on an unknown instance is accepted", file: V, edits: [["if (!world.instances[e.instance]) fail(", "if (false) fail("]] },
  { id: "vd28", description: "a world not marked synthetic is accepted", file: V, edits: [["if (world.contract !== `mecon-endpoint-discovery/${profile.version}` || world.synthetic !== true) fail(", "if (false) fail("]] },
  { id: "vd29", description: "a README that omits a file is accepted", file: V, edits: [["if (!readme.includes(f)) fail(`README.md does not reference ${f}`);", ""]] },
  { id: "vd30", description: "a README that omits the version is accepted", file: V, edits: [["if (!readme.includes(`Version \\`${profile.version}\\``)) fail(", "if (false) fail("]] },
  { id: "vd32", description: "a README that omits a browser constraint is accepted", file: V, edits: [["if (!readme.includes(b.id)) fail(", "if (false) fail("]] },
  { id: "vd33", description: "a host name that is not reserved is accepted", file: V, edits: [["&& !HOST_OK.test(h)) fail(", "&& false) fail("]] },
  { id: "vd34", description: "an address that is not reserved is accepted", file: V, edits: [["if (!doc && !priv) fail(", "if (false) fail("]] },
  { id: "vd35", description: "an issue number is accepted", file: V, edits: [["if (/#\\d+/.test(text)) fail(", "if (false) fail("]] },
  { id: "vd36", description: "a literal token is accepted", file: V, edits: [["if (/Bearer (?!<token>)[A-Za-z0-9._~-]{8,}/.test(text)) fail(", "if (false) fail("]] },
  { id: "vd37", description: "a repeated case id is accepted", file: V, edits: [["if (seenIds.has(c.id)) fail(", "if (false) fail("]] },
  { id: "vd38", description: "a repeated rule id is accepted", file: V, edits: [["if (ruleIds.size !== profile.rules.length) fail(", "if (false) fail("]] },
  { id: "vd39", description: "a case of another version is accepted", file: V, edits: [["if (doc.contract !== `mecon-endpoint-discovery/${profile.version}`) fail(", "if (false) fail("]] },
  { id: "vd40", description: "a case file that does not match its schema is accepted", file: V, edits: [["if (!caseSchema(doc)) { fail(", "if (false) { fail("]] },
  { id: "vd41", description: "an unknown step is accepted", file: V, edits: [["default: errors.push(`${at(i, st)}: unknown step`); return;", "default: return;"]] },
  { id: "vd42", description: "a crashing replay is accepted", file: V, edits: [["catch (err) { replayed = [`${c.id}: the replay crashed: ${err.message}`]; }", "catch (err) { replayed = []; }"]] },
  { id: "vd43", description: "a mismatch is accepted", file: V, edits: [["if (!subset(st.expect, r)) errors.push(", "if (false) errors.push("]] },
  { id: "vd44", description: "a profile that does not match its schema is accepted", file: V, edits: [["{ fail('profile.json does not match profile.schema.json'); return { checked, failures, cases: 0 }; }", "{ }"]] },
  { id: "vd45", description: "a README with an address in the private range outside 172.16 to 172.31 is accepted", file: V, edits: [["(a === 172 && b >= 16 && b <= 31)", "(a === 172 && b >= 16)"]] },
  { id: "vd46", description: "the 192.168 range is any 192.x", file: V, edits: [["(a === 192 && b === 168);", "(a === 192);"]] },
  { id: "vd47", description: "a document address range is wider", file: V, edits: [["(a === 198 && b === 51 && c === 100)", "(a === 198 && b === 51)"]] },
  { id: "vd48", description: "the control step is not matched to an acceptance of an enrolment", file: V, edits: [["/\"accepted\":true|\"up\"|\"error\":null|\"rechecked\":true|\"sent\":true/", "/.*/"]] },
  { id: "vd49", description: "a step with a refusal in an expectation is not counted", file: V, edits: [["typeof e.error === 'string' ||", "false ||"]] },
  { id: "vd50", description: "a refused grant is not a refusal", file: V, edits: [["return e.accepted === false ||", "return false ||"]] },
  { id: "fm1", description: "a public catalogue may list a private entry", file: R, edits: [["  if (doc.form === 'public' && doc.endpoints.some(isPrivateEntry)) return { ok: false, reason: 'address_in_public_form' };\n", ""]] },
  { id: "fm1b", description: "an address literal is not a private entry", file: R, edits: [["/^https:\\/\\/\\d{1,3}(\\.\\d{1,3}){3}(:\\d+)?$/.test(e.origin ?? '')", "false"]] },
  { id: "fm1c", description: "a pinned key is not a private entry", file: R, edits: [["e.tls?.mode === 'pinned_spki' || /^https", "/^https"]] },
  { id: "fm2", description: "a caller with no entitlement is given the full form", file: R, edits: [["doc: full.form === 'full' && !entitled ? this.catalogues[`${ep.catalogue}:public`] : full }", "doc: full }"]] },
  { id: "fm3", description: "any session id entitles to the full form", file: R, edits: [["req.invitation || (s0 && s0.expires > this.now && !inst.disabled.has(s0.user))", "req.invitation || !!req.sid"]] },
  { id: "fm3b", description: "an ended session entitles to the full form", file: R, edits: [["(s0 && s0.expires > this.now && !inst.disabled", "(s0 && !inst.disabled"]] },
  { id: "fm3c", description: "a disabled user entitles to the full form", file: R, edits: [["(s0 && s0.expires > this.now && !inst.disabled.has(s0.user))", "(s0 && s0.expires > this.now)"]] },
  { id: "fm4", description: "an invitation does not entitle to the full form", file: R, edits: [["const entitled = req.invitation || (", "const entitled = ("]] },
  { id: "fm5", description: "a refresh does not use the session", file: R, edits: [["{ op: 'catalogue', sid: this.persist.sessions[src.id]?.sid }", "{ op: 'catalogue' }"]] },
  { id: "fm5b", description: "an enrolment does not use the invitation", file: R, edits: [["{ op: 'catalogue', invitation: true }", "{ op: 'catalogue' }"]] },
  { id: "fm6", description: "a public refresh removes held private entries", file: R, edits: [["    if (doc.form === 'public') for (const [id, e] of Object.entries(this.eps)) if (!keep[id] && isPrivateEntry({ tls: e.tls, origin: e.origin }) && !revoked.has(e.instance)) keep[id] = e;\n", ""]] },
  { id: "fm6b", description: "a public refresh keeps the entries of a revoked instance", file: R, edits: [[" && !revoked.has(e.instance)) keep[id] = e;", ") keep[id] = e;"]] },
  { id: "fm6c", description: "every public refresh keeps every held entry", file: R, edits: [["if (!keep[id] && isPrivateEntry({ tls: e.tls, origin: e.origin }) &&", "if (!keep[id] &&"]] },
  { id: "vd51", description: "a README that omits a decision is accepted", file: V, edits: [["if (!readme.includes(d.decision)) fail(", "if (false) fail("]] },
  { id: "vd52", description: "a decision naming no rule is accepted", file: V, edits: [["if (!profile.rules.some((x) => x.id === r)) fail(", "if (false) fail("]] },
  { id: "wl1", description: "a web client probes a local endpoint", file: R, edits: [["(!WEB_KINDS.includes(e.kind) || e.tls?.mode === 'pinned_spki')", "e.tls?.mode === 'pinned_spki'"]] },
  { id: "wl2", description: "a web client uses a pinned endpoint", file: R, edits: [["(!WEB_KINDS.includes(e.kind) || e.tls?.mode === 'pinned_spki')", "!WEB_KINDS.includes(e.kind)"]] },
  { id: "wl3", description: "a native client is refused a local endpoint", file: R, edits: [["return this.kind === 'web' && (", "return ("]] },
  { id: "wl4", description: "the web kinds include local", file: R, edits: [["export const WEB_KINDS = ['cloud', 'proxy'];", "export const WEB_KINDS = ['local', 'cloud', 'proxy'];"]] },
  { id: "wl5", description: "a web client is not told of a change of origin", file: R, edits: [["      this.notice = `endpoint_changed:${e.id}`;\n", ""]] },
  { id: "wl6", description: "an unsupported endpoint is counted as probed", file: R, edits: [["      if (this.unsupported(e)) { e.status = 'unsupported'; continue; }\n", "      if (this.unsupported(e)) { e.status = 'unsupported'; e.probeCount = (e.probeCount ?? 0) + 1; continue; }\n"]] },
  { id: "wl7", description: "an identity request is not counted", file: R, edits: [["    this.endpoints[epId].identityRequests += 1;\n", ""]] },
  { id: "df1", description: "any 4xx is a definite refusal", file: R, edits: [["if (DEFINITE_REFUSALS.includes(r.status)) {", "if (r.status >= 400 && r.status < 500) {"]] },
  { id: "df2", description: "a 429 is ambiguous", file: R, edits: [["    if (r.status === 429) { at.state = 'waiting'; at.wait = 'throttled'; at.retryAt = this.now + r.retry_after; return { posted: true, state: 'waiting', wait: 'throttled', retry_after: r.retry_after }; }\n", ""]] },
  { id: "df3", description: "a 401 is ambiguous", file: R, edits: [["      at.state = 'waiting'; at.wait = 'unauthenticated';\n      return { posted: true, state: 'waiting', wait: 'unauthenticated' };\n", "      at.state = 'ambiguous';\n      return { posted: true, state: 'ambiguous' };\n"]] },
  { id: "df4", description: "a throttled attempt is posted again at once", file: R, edits: [["const ready = at.wait === 'unauthenticated' || this.now >= at.retryAt;", "const ready = true;"]] },
  { id: "df4b", description: "a throttled attempt is posted one second late", file: R, edits: [["|| this.now >= at.retryAt;", "|| this.now > at.retryAt;"]] },
  { id: "df5", description: "a waiting attempt is posted to another instance", file: R, edits: [["if (e && ready && e.instance === at.instance && this.state === 'connected') {", "if (e && ready && this.state === 'connected') {"]] },
  { id: "df6", description: "a 409 is not a definite refusal", file: R, edits: [["export const DEFINITE_REFUSALS = [400, 403, 404, 409, 422];", "export const DEFINITE_REFUSALS = [400, 403, 404, 422];"]] },
  { id: "df7", description: "a 401 does not drop the session", file: R, edits: [["      delete this.persist.sessions[e.id];\n      if (this.active === e.id) this.state = 'needs_signin';\n      at.state = 'waiting'", "      if (this.active === e.id) this.state = 'needs_signin';\n      at.state = 'waiting'"]] },
  { id: "df8", description: "a 401 does not ask for a sign-in", file: R, edits: [["      if (this.active === e.id) this.state = 'needs_signin';\n      at.state = 'waiting'", "      at.state = 'waiting'"]] },
  { id: "df9", description: "a waiting attempt waits for a session of no kind", file: R, edits: [["const ready = at.wait === 'unauthenticated' ||", "const ready = at.wait === 'never' ||"]] },
  { id: "gd1", description: "the Deployment id is the hash of the key text", file: R, edits: [["update(Buffer.from(genesisPublicKey, 'base64url'))", "update(genesisPublicKey)"]] },
  { id: "gd2", description: "the Deployment id is 64 bits", file: R, edits: [["digest('hex').slice(0, 32)}`;\nexport const digestOf", "digest('hex').slice(0, 16)}`;\nexport const digestOf"]] },
  { id: "vc1", description: "a different document under the held version is accepted", file: R, edits: [["    if (doc.version === pinned.version && pinned.digests?.[doc.form] !== undefined && pinned.digests[doc.form] !== digestOf(doc)) return { ok: false, reason: 'version_conflict' };\n", ""]] },
  { id: "vc2", description: "the digest is not compared by form", file: R, edits: [["pinned.digests?.[doc.form] !== undefined && pinned.digests[doc.form] !== digestOf(doc)", "Object.values(pinned.digests ?? {}).length && !Object.values(pinned.digests).includes(digestOf(doc))"]] },
  { id: "vc3", description: "the digest of an accepted document is not kept", file: R, edits: [["pin.digests = r.doc.version === pin.version ? { ...pin.digests, [r.doc.form]: digestOf(r.doc) } : { [r.doc.form]: digestOf(r.doc) };\n    pin.version", "pin.version"]] },
  { id: "vc4", description: "a higher version keeps the old digests", file: R, edits: [[": { [r.doc.form]: digestOf(r.doc) };\n    pin.version", ": { ...pin.digests, [r.doc.form]: digestOf(r.doc) };\n    pin.version"]] },
  { id: "vc5", description: "the digest includes the signature", file: R, edits: [["export const digestOf = (doc) => sha(canon(strip(doc)));", "export const digestOf = (doc) => sha(canon(doc));"]] },
  { id: "iv1", description: "a newer catalogue named in an identity answer is not fetched", file: R, edits: [["    if (r.body.catalogue_version > this.cat.version) {\n      this.fetchCatalogue(e);", "    if (r.body.catalogue_version > this.cat.version) {"]] },
  { id: "iv2", description: "an endpoint that cannot show the catalogue it names is not refused", file: R, edits: [["      if (this.cat.version < r.body.catalogue_version) return this.refuse(e, 'catalogue_unproven');\n", ""]] },
  { id: "iv3", description: "an equal version triggers a fetch", file: R, edits: [["if (r.body.catalogue_version > this.cat.version) {", "if (r.body.catalogue_version >= this.cat.version) {"]] },
  { id: "iv5", description: "the catalogue version is not in the answer", file: R, edits: [["catalogue_version: as?.catalogue_version ?? this.catalogues[ep.catalogue].version,", "catalogue_version: as?.catalogue_version ?? 1,"]] },
  { id: "rl1", description: "the identity route has no limit", file: R, edits: [["    if (log.length >= PARAMS.identity_rate_per_min) return { err: 'throttled', retry_after: log[0] + 60 - this.now };\n", ""]] },
  { id: "rl2", description: "the limit is 601 a minute", file: R, edits: [["  identity_rate_per_min: 600,", "  identity_rate_per_min: 601,"]] },
  { id: "rl3", description: "the window is a second too long", file: R, edits: [["while (log.length && log[0] <= this.now - 60) log.shift();", "while (log.length && log[0] < this.now - 60) log.shift();"]] },
  { id: "rl4", description: "the limit is shared by every source", file: R, edits: [["`${epId}/${caller}`", "`${epId}`"]] },
  { id: "rl5", description: "Retry-After is wrong", file: R, edits: [["retry_after: log[0] + 60 - this.now };", "retry_after: 60 };"]] },
  { id: "rl6", description: "a 429 on the identity route is a failed probe", file: R, edits: [["    if (r.err === 'throttled') {\n      e.next", "    if (r.err === 'throttled') return this.probeFailed(e);\n    if (r.err === 'throttled') {\n      e.next"]] },
  { id: "rl7", description: "a 429 on the identity route is not waited for", file: R, edits: [["      e.next = this.now + r.retry_after;\n      // Bounded", "      // Bounded"]] },
  { id: "hd1", description: "a handoff loses the draft text", file: R, edits: [["drafts: Object.entries(this.persist.drafts).map(([id, d]) => ({ id, text: d.text })),", "drafts: Object.entries(this.persist.drafts).map(([id]) => ({ id, text: '' })),"]] },
  { id: "rl8", description: "a 429 brings an endpoint up", file: R, edits: [["      return;\n    }\n    if (r.err) return this.probeFailed(e);", "      if (e.status !== 'up') { e.status = 'up'; e.upSince ??= this.now; e.oks += 1; }\n      return;\n    }\n    if (r.err) return this.probeFailed(e);"]] },
  { id: "rl9", description: "a 429 counts as a failure for an endpoint that is up", file: R, edits: [["      return;\n    }\n    if (r.err) return this.probeFailed(e);", "      if (e.status === 'up') { e.fails += 1; if (e.fails >= this.p.down_after) e.status = 'down'; }\n      return;\n    }\n    if (r.err) return this.probeFailed(e);"]] },
  { id: "vx1", description: "a re-issue at the same version with a later expiry is accepted", file: R, edits: [["pinned.digests[doc.form] !== digestOf(doc)) return { ok: false, reason: 'version_conflict' }", "pinned.digests[doc.form] !== digestOf({ ...doc, expires_at: 0, issued_at: 0 })) return { ok: false, reason: 'version_conflict' }"]] },
  { id: "rl10", description: "a 429 keeps an up endpoint up without bound", file: R, edits: [["if (e.status === 'up' && this.now - e.lastProven > this.p.throttle_down_after_s) {", "if (false) {"]] },
  { id: "rl11", description: "the bound is a second short", file: R, edits: [["this.now - e.lastProven > this.p.throttle_down_after_s", "this.now - e.lastProven >= this.p.throttle_down_after_s"]] },
  { id: "rl12", description: "the bound is 44 seconds", file: R, edits: [["  throttle_down_after_s: 45,", "  throttle_down_after_s: 44,"]] },
  // the invitation parser and its checks
  { id: "pi1", description: "an invitation whose link is http is read", file: R, edits: [["!/^https:\\/\\//.test(text)) return refuseInvitation('not_https');\n  if (text.length > INVITATION.max_length) return refuseInvitation('too_long');\n  const seen = {};", "false) return refuseInvitation('not_https');\n  if (text.length > INVITATION.max_length) return refuseInvitation('too_long');\n  const seen = {};"]] },
  { id: "pi2", description: "an invitation of any length is read", file: R, edits: [["  if (text.length > INVITATION.max_length) return refuseInvitation('too_long');\n  const seen = {};", "  const seen = {};"]] },
  { id: "pi2b", description: "an invitation of exactly 2048 characters is too long", file: R, edits: [["text.length > INVITATION.max_length) return refuseInvitation('too_long');\n  const seen = {};", "text.length >= INVITATION.max_length) return refuseInvitation('too_long');\n  const seen = {};"]] },
  { id: "pi3", description: "the fields are read from the query instead of the fragment", file: R, edits: [["const h = text.indexOf('#'); return h < 0 ? '' : text.slice(h + 1); };", "const h = text.indexOf('?'); return h < 0 ? '' : text.slice(h + 1).split('#')[0]; };"]] },
  { id: "pi3b", description: "the fields are read from the query as well as the fragment", file: R, edits: [["const h = text.indexOf('#'); return h < 0 ? '' : text.slice(h + 1); };", "const h = text.indexOf('#'); return (h < 0 ? '' : text.slice(h + 1)) + '&' + (text.split('#')[0].split('?')[1] ?? ''); };"]] },
  { id: "pi4", description: "the bootstrap origin must equal the origin of the link", file: R, edits: [["if (!INVITE_ORIGIN_PATTERN.test(o)) return refuseInvitation('bad_origin');", "if (!INVITE_ORIGIN_PATTERN.test(o) || !text.startsWith(`${o}/`)) return refuseInvitation('bad_origin');"]] },
  { id: "pi5", description: "a missing version is accepted", file: R, edits: [["if (!seen.v) return refuseInvitation('missing_field');", "if (!seen.v) seen.v = ['1'];"]] },
  { id: "pi6", description: "a repeated version is accepted", file: R, edits: [["  if (seen.v.length > 1) return refuseInvitation('repeated_field');\n", ""]] },
  { id: "pi7", description: "any version is read", file: R, edits: [["  if (decode(seen.v[0]) !== INVITATION.format_version) return refuseInvitation('unsupported_version');\n", ""]] },
  { id: "pi8", description: "a repeated Deployment id, origin, token or genesis key is accepted", file: R, edits: [["  for (const k of ['d', 'o', 'i', 'g']) if ((seen[k]?.length ?? 0) > 1) return refuseInvitation('repeated_field');\n", ""]] },
  { id: "pi8b", description: "a repeated token is accepted", file: R, edits: [["for (const k of ['d', 'o', 'i', 'g']) if (", "for (const k of ['d', 'o', 'g']) if ("]] },
  { id: "pi8c", description: "a repeated unknown name is refused", file: R, edits: [["for (const k of ['d', 'o', 'i', 'g']) if (", "for (const k of Object.keys(seen)) if ("]] },
  { id: "pi9", description: "a missing Deployment id is called a bad one", file: R, edits: [["if (!seen.d) return refuseInvitation('missing_field');", "if (!seen.d) seen.d = [''];"]] },
  { id: "pi10", description: "any Deployment id is accepted", file: R, edits: [["if (d === null || !DEPLOYMENT_ID_PATTERN.test(d)) return refuseInvitation('bad_field');", "if (d === null) return refuseInvitation('bad_field');"]] },
  { id: "pi10b", description: "a Deployment id may use upper case digits", file: R, edits: [["DEPLOYMENT_ID_PATTERN = /^dep_[0-9a-f]{32}$/;", "DEPLOYMENT_ID_PATTERN = /^dep_[0-9a-fA-F]{32}$/;"]] },
  { id: "pi10c", description: "a Deployment id may be longer than 32 digits", file: R, edits: [["DEPLOYMENT_ID_PATTERN = /^dep_[0-9a-f]{32}$/;", "DEPLOYMENT_ID_PATTERN = /^dep_[0-9a-f]{32}/;"]] },
  { id: "pi11", description: "a missing bootstrap origin is called a bad one", file: R, edits: [["if (!seen.o) return refuseInvitation('missing_field');", "if (!seen.o) seen.o = [''];"]] },
  { id: "pi12", description: "a bootstrap origin may be http", file: R, edits: [["INVITE_ORIGIN_PATTERN = /^https:\\/\\/[a-z0-9.-]+(:\\d{1,5})?$/;", "INVITE_ORIGIN_PATTERN = /^https?:\\/\\/[a-z0-9.-]+(:\\d{1,5})?$/;"]] },
  { id: "pi12b", description: "a bootstrap origin may carry a path", file: R, edits: [["INVITE_ORIGIN_PATTERN = /^https:\\/\\/[a-z0-9.-]+(:\\d{1,5})?$/;", "INVITE_ORIGIN_PATTERN = /^https:\\/\\/[a-z0-9./-]+(:\\d{1,5})?$/;"]] },
  { id: "pi12c", description: "a bootstrap origin may have an upper case host", file: R, edits: [["INVITE_ORIGIN_PATTERN = /^https:\\/\\/[a-z0-9.-]+(:\\d{1,5})?$/;", "INVITE_ORIGIN_PATTERN = /^https:\\/\\/[A-Za-z0-9.-]+(:\\d{1,5})?$/;"]] },
  { id: "pi12d", description: "a bootstrap origin may carry a query or a fragment after its port", file: R, edits: [["INVITE_ORIGIN_PATTERN = /^https:\\/\\/[a-z0-9.-]+(:\\d{1,5})?$/;", "INVITE_ORIGIN_PATTERN = /^https:\\/\\/[a-z0-9.-]+(:\\d{1,5})?/;"]] },
  { id: "pi12e", description: "a bootstrap origin may carry user information", file: R, edits: [["INVITE_ORIGIN_PATTERN = /^https:\\/\\/[a-z0-9.-]+(:\\d{1,5})?$/;", "INVITE_ORIGIN_PATTERN = /^https:\\/\\/[a-z0-9.@-]+(:\\d{1,5})?$/;"]] },
  { id: "pi12f", description: "a bootstrap origin may have a port of any length", file: R, edits: [["INVITE_ORIGIN_PATTERN = /^https:\\/\\/[a-z0-9.-]+(:\\d{1,5})?$/;", "INVITE_ORIGIN_PATTERN = /^https:\\/\\/[a-z0-9.-]+(:\\d+)?$/;"]] },
  { id: "pi13", description: "any invite token is accepted", file: R, edits: [["if (token === null || !INVITE_TOKEN_PATTERN.test(token)) return refuseInvitation('bad_field');", "if (token === null) return refuseInvitation('bad_field');"]] },
  { id: "pi13b", description: "a token of 21 characters is accepted", file: R, edits: [["INVITE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{22,86}$/;", "INVITE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{21,86}$/;"]] },
  { id: "pi13c", description: "a token of 87 characters is accepted", file: R, edits: [["INVITE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{22,86}$/;", "INVITE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{22,87}$/;"]] },
  { id: "pi13d", description: "a padded token is accepted", file: R, edits: [["INVITE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{22,86}$/;", "INVITE_TOKEN_PATTERN = /^[A-Za-z0-9_=-]{22,86}$/;"]] },
  { id: "pi13e", description: "a token in standard base64 is accepted", file: R, edits: [["INVITE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{22,86}$/;", "INVITE_TOKEN_PATTERN = /^[A-Za-z0-9_+/-]{22,86}$/;"]] },
  { id: "pi14", description: "a percent-encoded value is not decoded", file: R, edits: [["try { return decodeURIComponent(v); }", "try { return v; }"]] },
  { id: "pi14b", description: "a broken percent-encoding is read as it is", file: R, edits: [["catch { return null; }", "catch { return v; }"]] },
  { id: "pi15", description: "an unknown name is refused", file: R, edits: [["  const seen = {};\n  for (const [k, v] of pairsOf(fragmentOf(text))) (seen[k] ??= []).push(v);\n", "  const seen = {};\n  for (const [k, v] of pairsOf(fragmentOf(text))) (seen[k] ??= []).push(v);\n  if (Object.keys(seen).some((k) => !INVITATION.fields.includes(k))) return refuseInvitation('bad_field');\n"]] },
  { id: "pi16", description: "a percent-encoded name is read as the name it spells", file: R, edits: [["[x.slice(0, k), x.slice(k + 1)]; });", "[decode(x.slice(0, k)) ?? '', x.slice(k + 1)]; });"]] },
  { id: "pi16b", description: "a name is matched without regard to case", file: R, edits: [["(seen[k] ??= []).push(v);", "(seen[k.toLowerCase()] ??= []).push(v);"]] },
  { id: "pi21", description: "an invitation with no token has an undefined token", file: R, edits: [["  let token = null;", "  let token;"]] },
  { id: "pi23", description: "the QR payload is not the invitation URL itself", file: R, edits: [["export const qrPayload = (link) => link;", "export const qrPayload = (link) => `${link}\\n`;"]] },
  { id: "pi24", description: "a scanned code is read only for the link domain", file: R, edits: [["export const scanQr = (text) => parseInvitation(text);", "export const scanQr = (text) => (/^https:\\/\\/link\\.example\\.org/.test(text) ? parseInvitation(text) : { accepted: false, reason: 'not_https' });"]] },
  { id: "pi25", description: "a typed URL with no Deployment id is read as an invitation", file: R, edits: [["if (pairsOf(fragmentOf(text)).some(([k]) => k === 'd'))", "if (true)"]] },
  { id: "pi25b", description: "a typed URL with a Deployment id is a single endpoint", file: R, edits: [["if (pairsOf(fragmentOf(text)).some(([k]) => k === 'd'))", "if (false)"]] },
  { id: "pi26", description: "a typed http URL is read", file: R, edits: [["!/^https:\\/\\//.test(text)) return refuseInvitation('not_https');\n  if (text.length > INVITATION.max_length) return refuseInvitation('too_long');\n  if (pairsOf", "!/^https?:\\/\\//.test(text)) return refuseInvitation('not_https');\n  if (text.length > INVITATION.max_length) return refuseInvitation('too_long');\n  if (pairsOf"]] },
  { id: "pi27", description: "a typed URL with user information is read", file: R, edits: [["  if (u.username || u.password) return refuseInvitation('bad_origin');\n", ""]] },
  { id: "pi28", description: "a typed URL of any length is read", file: R, edits: [["  if (text.length > INVITATION.max_length) return refuseInvitation('too_long');\n  if (pairsOf", "  if (pairsOf"]] },
  { id: "pi29", description: "a typed URL keeps its path", file: R, edits: [["origin: u.origin };", "origin: text };"]] },
  { id: "pi29b", description: "a typed URL that cannot be parsed is read", file: R, edits: [["try { u = new URL(text); } catch { return refuseInvitation('bad_origin'); }", "try { u = new URL(text); } catch { u = { username: '', password: '', origin: 'https://x.example.org' }; }"]] },
  { id: "vp1", description: "a profile invitation section that differs from the reference is accepted", file: V, edits: [["fail('profile.json invitation differs from the reference');", "void 0;"]] },
  { id: "vp2", description: "an invitation refusal no case asserts is accepted", file: V, edits: [["  for (const r of profile.invitation.refusals) if (!asserted.invitation.has(r)) fail(`no case asserts the invitation refusal ${r}`);\n", ""]] },
  { id: "vp3", description: "a refusal of a parsed invitation is not counted as asserted", file: V, edits: [["['parse_invitation', 'scan_qr', 'typed_url'].includes(s.do) && e.reason", "['scan_qr', 'typed_url'].includes(s.do) && e.reason"]] },
  { id: "vp4", description: "an invitation step is not padded", file: V, edits: [["(st.pad_to ? `${st.url}&x=${'a'.repeat(Math.max(0, st.pad_to - st.url.length - 3))}` : st.url)", "st.url"]] },
  { id: "vp5", description: "an invitation step is padded one character short", file: V, edits: [["st.pad_to - st.url.length - 3", "st.pad_to - st.url.length - 4"]] },
  { id: "vp6", description: "a golden parsed invitation is not checked", file: V, edits: [["['invitation', examples.invitation, true],", ""]] },
  { id: "vp7a", description: "a parsed invitation with http origin is accepted", file: V, edits: [["['invitation', examples.invalid.invitation_http_origin, false],", ""]] },
  { id: "vp7b", description: "a parsed invitation with origin with path is accepted", file: V, edits: [["['invitation', examples.invalid.invitation_origin_with_path, false],", ""]] },
  { id: "vp7c", description: "a parsed invitation with short token is accepted", file: V, edits: [["['invitation', examples.invalid.invitation_short_token, false],", ""]] },
  { id: "vp7d", description: "a parsed invitation with padded token is accepted", file: V, edits: [["['invitation', examples.invalid.invitation_padded_token, false],", ""]] },
  { id: "vp7e", description: "a parsed invitation with without token field is accepted", file: V, edits: [["['invitation', examples.invalid.invitation_without_token_field, false],", ""]] },
  // draft.3: the signature and pin texts, the real wire vectors and the shapes of the grant, exchange and endpoint session
  { id: "sg1", description: "the stand-in signature is 32 bytes, not 64", file: R, edits: [["createHash('sha512').update(publicKey + canon(payload))", "createHash('sha256').update(publicKey + canon(payload))"]] },
  { id: "sg2", description: "the stand-in signature does not bind the public key", file: R, edits: [["update(publicKey + canon(payload))", "update(canon(payload))"]] },
  { id: "sg3", description: "a pin of the stand-in world is 64 bytes", file: R, edits: [["createHash('sha256').update(`pin:${label}`)", "createHash('sha512').update(`pin:${label}`)"]] },
  { id: "sg4", description: "a signature is accepted whatever its text", file: R, edits: [["typeof sig === 'string' && sig === standIn", "typeof sig === 'string'"]] },
  { id: "wm1", description: "the wire verifier accepts a signature of any length", file: W, edits: [["!/^[A-Za-z0-9_-]{86}$/.test(signature) || ", ""]] },
  { id: "wm2", description: "the wire verifier accepts a public key of any length", file: W, edits: [["|| typeof publicKey !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(publicKey)", ""]] },
  { id: "wm3", description: "the seed text is another", file: W, edits: [["export const SEED_PREFIX = 'mecon-test-seed:'", "export const SEED_PREFIX = 'mecon-test-seeds:'"]] },
  { id: "wm4", description: "the canonical bytes include the signature field", file: W, edits: [["export const jcsOf = (doc) => { const { signature, ...rest } = doc; return canon(rest); };", "export const jcsOf = (doc) => canon(doc);"]] },
  { id: "vw1", description: "a wrong seed in the keys vector is accepted", file: V, edits: [["if (k.seed_hex !== createHash('sha256').update(`${SEED_PREFIX}${k.label}`).digest('hex')) bad(", "if (false) bad("]] },
  { id: "vw2", description: "a public key of another length is accepted", file: V, edits: [["if (!/^[A-Za-z0-9_-]{43}$/.test(k.public_key)) bad(", "if (false) bad("]] },
  { id: "vw3", description: "a public key that is not the key of its seed is accepted", file: V, edits: [["if (k.public_key !== publicKeyOf(k.label)) bad(", "if (false) bad("]] },
  { id: "vw4", description: "a Deployment id that is not the genesis key hash is accepted", file: V, edits: [["if (v.deployment_id !== deploymentIdOf(genesisKey)) bad(", "if (false) bad("]] },
  { id: "vw5", description: "a signature of another length is accepted", file: V, edits: [["if (!SIGNATURE_PATTERN.test(v.signature) || Buffer.from(v.signature, 'base64url').length !== 64) bad(", "if (false) bad("]] },
  { id: "vw6", description: "a document carrying another signature than its vector is accepted", file: V, edits: [["if (sig !== v.signature) bad(", "if (false) bad("]] },
  { id: "vw7", description: "canonical bytes that are not the canonical form are accepted", file: V, edits: [["if (v.jcs !== jcsOf(v.document)) bad(", "if (false) bad("]] },
  { id: "vw8", description: "a public key that is not the signer's is accepted", file: V, edits: [["if (v.public_key !== publicKeyOf(v.signed_by)) bad(", "if (false) bad("]] },
  { id: "vw9", description: "a signature that does not verify is accepted", file: V, edits: [["if (!verifyText(v.public_key, v.jcs, v.signature)) bad(", "if (false) bad("]] },
  { id: "vw10", description: "a signed document that fails its schema is accepted", file: V, edits: [["if (!check(v.document)) bad(", "if (false) bad("]] },
  { id: "vw11", description: "a link signed by another key than the one it leaves is accepted", file: V, edits: [["if (v.schema === 'root_link' && d.from !== v.public_key) bad(", "if (false) bad("]] },
  { id: "vw12", description: "a catalogue not signed by its root key is accepted", file: V, edits: [["if (d.root_key !== v.public_key) bad(", "if (false) bad("]] },
  { id: "vw13", description: "a Deployment id that is not the genesis hash of a catalogue is accepted", file: V, edits: [["if (d.genesis_key !== genesisKey || d.deployment_id !== deploymentIdOf(d.genesis_key)) bad(", "if (false) bad("]] },
  { id: "vw14", description: "a chain link that is no vector is accepted", file: V, edits: [["if (!link || link.jcs !== jcsOf(l)) bad(", "if (false) bad("]] },
  { id: "vw15", description: "a document signed by an unlisted key is accepted", file: V, edits: [["if (listed !== v.public_key) bad(", "if (false) bad("]] },
  { id: "vw16", description: "a document of another Deployment is accepted", file: V, edits: [["if (d.deployment_id !== keysVector?.deployment_id) bad(", "if (false) bad("]] },
  { id: "vw17", description: "a DER that is no P-256 key is accepted", file: V, edits: [["if (!isP256Spki(der)) bad(", "if (false) bad("]] },
  { id: "vw18", description: "a DER that is not the stated key is accepted", file: V, edits: [["if (!der.equals(spkiOf(v.scalar_label))) bad(", "if (false) bad("]] },
  { id: "vw19", description: "a pin of another length is accepted", file: V, edits: [["if (!PIN_PATTERN.test(v.pin)) bad(", "if (false) bad("]] },
  { id: "vw20", description: "a pin that is not the SHA-256 of the DER is accepted", file: V, edits: [["if (v.pin !== createHash('sha256').update(der).digest('base64url')) bad(", "if (false) bad("]] },
  { id: "vw21", description: "a pin the catalogue does not list is accepted", file: V, edits: [["if (!pinned) bad(", "if (false) bad("]] },
  { id: "vw22", description: "another grant route is accepted", file: V, edits: [["if (rq.method !== 'POST' || rq.path !== '/api/endpoints/v1/grants') bad(", "if (false) bad("]] },
  { id: "vw23a", description: "a grant request without the cookie is accepted", file: V, edits: [["if (!rq.cookies.includes(SESSION_COOKIE) || !names.includes('x-csrf-token') || !names.includes('origin')) bad(v, 'the grant request", "if (!names.includes('x-csrf-token') || !names.includes('origin')) bad(v, 'the grant request"]] },
  { id: "vw23b", description: "a grant request without the CSRF token is accepted", file: V, edits: [["if (!rq.cookies.includes(SESSION_COOKIE) || !names.includes('x-csrf-token') || !names.includes('origin')) bad(v, 'the grant request", "if (!rq.cookies.includes(SESSION_COOKIE) || !names.includes('origin')) bad(v, 'the grant request"]] },
  { id: "vw23c", description: "a grant request without the Origin is accepted", file: V, edits: [["if (!rq.cookies.includes(SESSION_COOKIE) || !names.includes('x-csrf-token') || !names.includes('origin')) bad(v, 'the grant request", "if (!rq.cookies.includes(SESSION_COOKIE) || !names.includes('x-csrf-token')) bad(v, 'the grant request"]] },
  { id: "vw24", description: "a grant request body of another shape is accepted", file: V, edits: [["if (!grantPart('/properties/grant_request')(rq.body)) bad(", "if (false) bad("]] },
  { id: "vw25", description: "a grant answer that is not 200 is accepted", file: V, edits: [["if (an.status !== 200) bad(v, 'the grant answer is not 200');", "if (false) bad(v, 'the grant answer is not 200');"]] },
  { id: "vw26", description: "a grant answer that is no grant is accepted", file: V, edits: [["if (!g || !grantPart('/$defs/grant')(g.document)) bad(", "if (false) bad("]] },
  { id: "vw27", description: "a grant for another audience is accepted", file: V, edits: [["else if (g.document.aud !== rq.body.audience_instance_id) bad(", "else if (false) bad("]] },
  { id: "vw28", description: "another exchange route is accepted", file: V, edits: [["if (rq.method !== 'POST' || rq.path !== '/api/endpoints/v1/exchange') bad(", "if (false) bad("]] },
  { id: "vw29a", description: "an exchange with a cookie is accepted", file: V, edits: [["if (rq.cookies.length || names.includes('x-csrf-token') || names.includes('cookie') || !names.includes('origin')) bad(", "if (names.includes('x-csrf-token') || names.includes('cookie') || !names.includes('origin')) bad("]] },
  { id: "vw29b", description: "an exchange with a CSRF token is accepted", file: V, edits: [["if (rq.cookies.length || names.includes('x-csrf-token') || names.includes('cookie') || !names.includes('origin')) bad(", "if (rq.cookies.length || names.includes('cookie') || !names.includes('origin')) bad("]] },
  { id: "vw29c", description: "an exchange with a Cookie header is accepted", file: V, edits: [["if (rq.cookies.length || names.includes('x-csrf-token') || names.includes('cookie') || !names.includes('origin')) bad(", "if (rq.cookies.length || names.includes('x-csrf-token') || !names.includes('origin')) bad("]] },
  { id: "vw29d", description: "an exchange without an Origin is accepted", file: V, edits: [["if (rq.cookies.length || names.includes('x-csrf-token') || names.includes('cookie') || !names.includes('origin')) bad(", "if (rq.cookies.length || names.includes('x-csrf-token') || names.includes('cookie')) bad("]] },
  { id: "vw30", description: "an exchange body that is no grant is accepted", file: V, edits: [["if (!grantPart('/properties/exchange_request')(rq.body)) bad(", "if (false) bad("]] },
  { id: "vw31", description: "an exchange answer that is not 200 is accepted", file: V, edits: [["if (an.status !== 200) bad(v, 'the exchange answer is not 200');", "if (false) bad(v, 'the exchange answer is not 200');"]] },
  { id: "vw32a", description: "an exchange cookie of another name is accepted", file: V, edits: [["an.set_cookie?.name !== SESSION_COOKIE || ", "false || "]] },
  { id: "vw32b", description: "an exchange cookie with other attributes is accepted", file: V, edits: [["|| JSON.stringify([...(an.set_cookie?.attributes ?? [])].sort()) !== JSON.stringify([...SESSION_COOKIE_ATTRIBUTES].sort()) ||", "||"]] },
  { id: "vw32c", description: "an exchange cookie with a Domain is accepted", file: V, edits: [["|| an.set_cookie?.domain !== 'absent') bad(", "|| false) bad("]] },
  { id: "vw33", description: "an exchange answer body of another shape is accepted", file: V, edits: [["if (!grantPart('/$defs/exchange_answer')(an.body)) bad(", "if (false) bad("]] },
  { id: "vw34", description: "an exchanged session that outlives its source is accepted", file: V, edits: [["else if (an.body.expires > rq.body.grant.session_exp) bad(", "else if (false) bad("]] },
  { id: "vw35a", description: "a session check without the cookie is accepted", file: V, edits: [["if (!rq.cookies.includes(SESSION_COOKIE) || an.status !== 200 || !an.body_has?.includes('csrf_token')) bad(", "if (an.status !== 200 || !an.body_has?.includes('csrf_token')) bad("]] },
  { id: "vw35b", description: "a session check that is not 200 is accepted", file: V, edits: [["if (!rq.cookies.includes(SESSION_COOKIE) || an.status !== 200 || !an.body_has?.includes('csrf_token')) bad(", "if (!rq.cookies.includes(SESSION_COOKIE) || !an.body_has?.includes('csrf_token')) bad("]] },
  { id: "vw35c", description: "a session check answer without a CSRF token is accepted", file: V, edits: [["if (!rq.cookies.includes(SESSION_COOKIE) || an.status !== 200 || !an.body_has?.includes('csrf_token')) bad(", "if (!rq.cookies.includes(SESSION_COOKIE) || an.status !== 200) bad("]] },
  { id: "vw36a", description: "a sign-out without the cookie is accepted", file: V, edits: [["if (!rq.cookies.includes(SESSION_COOKIE) || !names.includes('x-csrf-token') || !names.includes('origin')) bad(v, 'the sign-out", "if (!names.includes('x-csrf-token') || !names.includes('origin')) bad(v, 'the sign-out"]] },
  { id: "vw36b", description: "a sign-out without the CSRF token is accepted", file: V, edits: [["if (!rq.cookies.includes(SESSION_COOKIE) || !names.includes('x-csrf-token') || !names.includes('origin')) bad(v, 'the sign-out", "if (!rq.cookies.includes(SESSION_COOKIE) || !names.includes('origin')) bad(v, 'the sign-out"]] },
  { id: "vw36c", description: "a sign-out without the Origin is accepted", file: V, edits: [["if (!rq.cookies.includes(SESSION_COOKIE) || !names.includes('x-csrf-token') || !names.includes('origin')) bad(v, 'the sign-out", "if (!rq.cookies.includes(SESSION_COOKIE) || !names.includes('x-csrf-token')) bad(v, 'the sign-out"]] },
  { id: "vw37", description: "a sign-out answer other than 204 or 401 is accepted", file: V, edits: [["if (![204, 401].includes(an.status)) bad(", "if (false) bad("]] },
  { id: "vw38", description: "an unknown wire route is accepted", file: V, edits: [["} else bad(v, `an unknown route: ${route}`);", "}"]] },
  { id: "vw39", description: "an unknown wire vector kind is accepted", file: V, edits: [["} else bad(v, `an unknown kind: ${v.kind}`);", "}"]] },
  { id: "vw40", description: "a vector citing no rule is accepted", file: V, edits: [["if (!ruleIds.has(v.rule)) bad(", "if (false) bad("]] },
  { id: "vw41", description: "a repeated vector id is accepted", file: V, edits: [["if (ids.has(v.id)) bad(v, 'id repeats');", "if (false) bad(v, 'id repeats');"]] },
  { id: "vw42", description: "a sign-out shown with one status only is accepted", file: V, edits: [["if (JSON.stringify(statuses) !== JSON.stringify([204, 401])) messages.push(", "if (false) messages.push("]] },
  { id: "vw43", description: "the rules the vectors cite do not count", file: V, edits: [["for (const r of wired.cited) cited.add(r);", ""]] },
  { id: "vw44", description: "the wire file need not be synthetic or of this version", file: V, edits: [["if (wire.contract !== `mecon-endpoint-discovery/${profile.version}` || wire.synthetic !== true) fail(", "if (false) fail("]] },
  { id: "vw45", description: "the README need not reference the wire file", file: V, edits: [["'fixtures/examples.json', 'fixtures/wire.json', 'cases/cases.schema.json'", "'fixtures/examples.json', 'cases/cases.schema.json'"]] },
  { id: "vw46", description: "the wire file is not scanned for unreserved hosts", file: V, edits: [[", ['fixtures/wire.json', JSON.stringify(wire)]]) scan", "]) scan"]] },
  { id: "vw47a", description: "the signature pattern of the profile need not be the reference", file: V, edits: [["profile.wire.signature.pattern !== SIGNATURE_PATTERN.source ||", "false ||"]] },
  { id: "vw47b", description: "the pin pattern of the profile need not be the reference", file: V, edits: [["|| profile.wire.pin.pattern !== PIN_PATTERN.source ||", "|| false ||"]] },
  { id: "vw47c", description: "the key pattern of the profile need not be the reference", file: V, edits: [["|| profile.wire.public_key.pattern !== '^[A-Za-z0-9_-]{43}$') fail(", "|| false) fail("]] },
  { id: "vw48", description: "the wire vectors are not checked against their schema", file: V, edits: [["['wire', wire, true],", ""]] },
  { id: "vw49a", description: "a catalogue with a short signature is accepted", file: V, edits: [["['catalogue', examples.invalid.catalogue_short_signature, false],", ""]] },
  { id: "vw49b", description: "a catalogue with a padded signature is accepted", file: V, edits: [["['catalogue', examples.invalid.catalogue_padded_signature, false],", ""]] },
  { id: "vw49c", description: "a catalogue chain link with the old signature text is accepted", file: V, edits: [["['catalogue', examples.invalid.catalogue_old_chain_signature, false],", ""]] },
  { id: "vw49d", description: "a catalogue with a short pin is accepted", file: V, edits: [["['catalogue', examples.invalid.catalogue_short_pin, false],", ""]] },
  { id: "vw49e", description: "a catalogue with a padded pin is accepted", file: V, edits: [["['catalogue', examples.invalid.catalogue_padded_pin, false],", ""]] },
  { id: "vw49f", description: "an identity answer with the old signature text is accepted", file: V, edits: [["['identity', examples.invalid.identity_hex_signature, false],", ""]] },
  { id: "vw49g", description: "a grant with a short signature is accepted", file: V, edits: [["['grant', { ...examples.grant_documents, grant: examples.invalid.grant_short_signature, exchange_request: { grant: examples.invalid.grant_short_signature } }, false],", ""]] },
  { id: "vw49h", description: "an exchange answer with a text expiry is accepted", file: V, edits: [["['grant', { ...examples.grant_documents, exchange_answer: examples.invalid.exchange_answer_text_expires }, false],", ""]] },
  { id: "vw49i", description: "an exchange answer carrying a session is accepted", file: V, edits: [["['grant', { ...examples.grant_documents, exchange_answer: examples.invalid.exchange_answer_with_session }, false],", ""]] },
];

// On a pull request (MUTATION_BASE set) only the mutants on changed lines run; otherwise every mutant does.
const SELECTED = selectChanged(MUTANTS, {
  fileOf: (m) => repoPath(m.file, ROOT),
  patternsOf: (m) => m.edits.map(([from]) => from),
  always: ['scripts/mutation-endpoint-discovery.mjs', 'endpoint-discovery-check.test.mjs'].map((p) => repoPath(p, ROOT)),
});
if (SELECTED.length === 0) { console.log('no mutants in the changed code; nothing to run'); process.exit(0); }

// MUTATION_SHARD=i/n runs only every n-th selected mutant from the i-th (1-based), so the set can run in parts under the
// 45-minute job cap. Sharded after the selection, so every part of a pull request's run stays on its changed lines.
const shard = /^(\d+)\/(\d+)$/.exec(process.env.MUTATION_SHARD ?? '1/1');
if (!shard || Number(shard[1]) < 1 || Number(shard[1]) > Number(shard[2])) { console.error('MUTATION_SHARD must be i/n with 1 <= i <= n'); process.exit(2); }
const RUN = SELECTED.filter((_, k) => k % Number(shard[2]) === Number(shard[1]) - 1);
if (RUN.length === 0) { console.log(`no selected mutant falls in shard ${shard[1]}/${shard[2]}; nothing to run`); process.exit(0); }

const WORKERS = Number(process.env.MUTATION_WORKERS ?? 4);

/** Runs the test file in a directory; returns the names of the tests that failed. */
const runTests = makeTestRunner('endpoint-discovery-check.test.mjs');

// Each worker owns a copy of the contracts directory, so the real files are never edited and a killed run leaves nothing behind.
const copies = Array.from({ length: WORKERS }, (_, k) => {
  const dir = mkdtempSync(join(tmpdir(), `mut-ed-${k}-`));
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
const lines = new Array(RUN.length);
const queue = RUN.map((m, k) => [m, k]);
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
console.log(`${killed} of ${RUN.length} mutants killed${shard[2] !== '1' ? ` (shard ${shard[1]}/${shard[2]} of ${SELECTED.length} selected)` : ''}; survivors: ${survivors.join(', ') || 'none'}; inconclusive: ${inconclusive.join(', ') || 'none'}; baseline after: ${after.status === 0 ? 'passes' : 'FAILS'}`);
process.exit(killed === RUN.length && after.status === 0 ? 0 : 1);
