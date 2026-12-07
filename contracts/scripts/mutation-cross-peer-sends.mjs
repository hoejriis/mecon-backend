#!/usr/bin/env node
/**
 * Mutation check for the cross-peer sends contract checks: the fake peers and world
 * (cross-peer-sends-reference.mjs) and the validator (validate-cross-peer-sends.mjs). A fake that no case catches
 * when broken proves nothing, so each rule of the fake and each check of the validator is broken once.
 * Run from contracts/:   node scripts/mutation-cross-peer-sends.mjs
 *
 * It runs the unmutated tests first as a control and aborts if they fail. Each mutant then breaks one rule in the
 * source (the pattern must occur exactly once), in a private copy of this directory, and runs `node --test cross-peer-sends-check.test.mjs`. A mutant counts
 * as killed only when the run names at least one failing test; a crash, a syntax error or a timeout is
 * "inconclusive", never a kill. Several copies run at once (MUTATION_WORKERS, default 4). Any survivor,
 * inconclusive mutant or failing control makes the exit code non-zero.
 */
import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoPath, selectChanged } from './lib/select-changed.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const R = 'cross-peer-sends-reference.mjs';
const V = 'validate-cross-peer-sends.mjs';

/** @type {Array<{id:string, description:string, file:string, edits:Array<[string,string]>}>} */
const MUTANTS = [
  // identity
  { id: 'k1', description: 'the attempt key leaves out the sending identity', file: R, edits: [["export const keyOf = (r) => `${r.deployment_id}/${r.identity_id}/${r.client_attempt_id}`;", "export const keyOf = (r) => `${r.deployment_id}/${r.client_attempt_id}`;"]] },
  { id: 'k2', description: 'the attempt key leaves out the Deployment', file: R, edits: [["export const keyOf = (r) => `${r.deployment_id}/${r.identity_id}/${r.client_attempt_id}`;", "export const keyOf = (r) => `x/${r.identity_id}/${r.client_attempt_id}`;"]] },
  { id: 'k3', description: 'the attempt key includes the peer-local attempt id', file: R, edits: [["export const keyOf = (r) => `${r.deployment_id}/${r.identity_id}/${r.client_attempt_id}`;", "export const keyOf = (r) => `${r.deployment_id}/${r.identity_id}/${r.client_attempt_id}${r.id ?? ''}`;"]] },
  { id: 'd1', description: 'the body digest follows the key order of the body', file: R, edits: [["export const canon = (v) => JSON.stringify(sortKeys(v));", "export const canon = (v) => JSON.stringify(v);"]] },
  { id: 'd2', description: 'the body digest ignores nested keys order', file: R, edits: [["v.map(sortKeys) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]))", "v.map(sortKeys) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]))"]] },
  { id: 'd3', description: 'the body digest ignores the body', file: R, edits: [["createHash('sha256').update(canon(body)).digest('hex')", "createHash('sha256').update(canon({})).digest('hex')"]] },
  { id: 'd4', description: 'a different body under the key is accepted again at the peer that holds the attempt', file: R, edits: [["if (mine) return mine.body_digest === digest ? { status: 200, attempt: this.view(key) } : { status: CONFLICT_STATUS, error: 'idempotency_conflict' };", "if (mine) return { status: 200, attempt: this.view(key) };"]] },
  { id: 'd5', description: 'a different body under the key is accepted at a peer that holds a copy', file: R, edits: [["    if (known.some((r) => r.body_digest !== digest)) return { status: CONFLICT_STATUS, error: 'idempotency_conflict' };\n", ""]] },
  { id: 'd6', description: 'the conflict answer is another status', file: R, edits: [["export const CONFLICT_STATUS = 409;", "export const CONFLICT_STATUS = 422;"]] },
  { id: 'd7', description: 'a conflict among records does not stop the transmission', file: R, edits: [["    if (others.some((r) => r.body_digest !== rec.body_digest)) {\n      rec.state = 'conflicted';\n      this.touch(rec);\n      return { transmitted: false, reason: 'conflicted' };\n    }\n", ""]] },
  { id: 'd9', description: 'a conflict is not published', file: R, edits: [["      rec.state = 'conflicted';\n      this.touch(rec);", "      rec.state = 'conflicted';"]] },
  // acceptance and read-through
  { id: 'a1', description: 'a peer that holds a copy accepts the attempt again', file: R, edits: [["    if (known.length) return { status: 200, attempt: this.view(key) };\n", ""]] },
  { id: 'a2', description: 'a request answered from a copy is answered 201', file: R, edits: [["    if (known.length) return { status: 200, attempt: this.view(key) };", "    if (known.length) return { status: 201, attempt: this.view(key) };"]] },
  { id: 'a3', description: 'a new attempt is accepted with 200', file: R, edits: [["{ status: 201, attempt: this.view(key) };\n    if (opt.dispatch", "{ status: 200, attempt: this.view(key) };\n    if (opt.dispatch"]] },
  { id: 'a4', description: 'a lost answer is a 500 that is not ambiguous', file: R, edits: [["{ status: 503, ambiguous: true }", "{ status: 503 }"]] },
  { id: 'a5', description: 'a lost answer does not keep the attempt', file: R, edits: [["    this.put(rec);\n    const out = opt.answer === 'lost' ? { status: 503, ambiguous: true } : { status: 201, attempt: this.view(key) };", "    if (opt.answer !== 'lost') this.put(rec);\n    const out = opt.answer === 'lost' ? { status: 503, ambiguous: true } : { status: 201, attempt: this.view(key) };"]] },
  { id: 'a6', description: 'an accepted attempt is not decided at once', file: R, edits: [["    if (opt.dispatch !== false) this.dispatch(key);", "    if (opt.dispatch === true) this.dispatch(key);"]] },
  { id: 'a7', description: 'an attempt accepted with dispatch held is decided anyway', file: R, edits: [["    if (opt.dispatch !== false) this.dispatch(key);", "    this.dispatch(key);"]] },
  { id: 'a8', description: 'the published tier of a new record is always the gateway tier', file: R, edits: [["state: 'accepted', tier_at_accept: this.tierFor(req.companion),", "state: 'accepted', tier_at_accept: this.gateways.size > 0 ? TIERS.gateway : TIERS.none,"]] },
  { id: 'a9', description: 'a new record starts at revision 0', file: R, edits: [["transmissions: 0, selection_rule: SELECTION_RULE, rev: 1,", "transmissions: 0, selection_rule: SELECTION_RULE, rev: 0,"]] },
  // the choice
  { id: 's1', description: 'a gateway holder is chosen before the Companion holder', file: R, edits: [["sort((a, b) => rank(a.tier_at_accept) - rank(b.tier_at_accept) || byId(a, b))", "sort((a, b) => rank(b.tier_at_accept) - rank(a.tier_at_accept) || byId(a, b))"]] },
  { id: 's2', description: 'the highest instance id is chosen among equals', file: R, edits: [["sort((a, b) => rank(a.tier_at_accept) - rank(b.tier_at_accept) || byId(a, b))", "sort((a, b) => rank(a.tier_at_accept) - rank(b.tier_at_accept) || byId(b, a))"]] },
  { id: 's3', description: 'the tier does not matter, only the instance id', file: R, edits: [["sort((a, b) => rank(a.tier_at_accept) - rank(b.tier_at_accept) || byId(a, b))", "sort((a, b) => byId(a, b))"]] },
  { id: 't1', description: 'a fresh tier is used in the choice instead of the one written at acceptance', file: R, edits: [["const winner = chooseTransmitter([rec, ...others]);", "const winner = chooseTransmitter([{ ...rec, tier_at_accept: this.tierFor(this.companionOf.get(key)) }, ...others]);"]] },
  { id: 't2', description: 'the tier written at acceptance is rewritten when an origin changes', file: R, edits: [["      if (!rec) continue;\n      if (this.dispatch(key)", "      if (!rec) continue;\n      rec.tier_at_accept = this.tierFor(this.companionOf.get(key)); this.touch(rec);\n      if (this.dispatch(key)"]] },
  { id: 't3', description: 'a peer that held no origin at acceptance ranks first', file: R, edits: [["const rank = (tier) => (tier === 0 ? 3 : tier);", "const rank = (tier) => tier;"]] },
  { id: 't4', description: 'a winner with no origin transmits through nothing', file: R, edits: [["    if (!via) return { transmitted: false, reason: 'no_origin' };\n", ""]] },
  { id: 't5', description: 'a peer that is not the winner but holds an origin transmits', file: R, edits: [["    if (winner && winner.peer_id !== this.id) {", "    if (winner && winner.peer_id !== this.id && !this.originFor(rec)) {"]] },
  { id: 't6', description: 'a peer with only copies shows the attempt as queued', file: R, edits: [["status = mine?.state === 'accepted' ? 'queued' : 'unknown';", "status = 'queued';"]] },
  { id: 't7', description: 'a yielded record shows the attempt as queued', file: R, edits: [["status = mine?.state === 'accepted' ? 'queued' : 'unknown';", "status = mine ? 'queued' : 'unknown';"]] },
  { id: 't8', description: 'a peer id that is not ASCII is accepted', file: R, edits: [["export const PEER_ID_PATTERN = /^[A-Za-z0-9._-]+$/;", "export const PEER_ID_PATTERN = /^.+$/u;"]] },
  { id: 't9', description: 'instance ids compare by UTF-16 code unit of a locale', file: R, edits: [["const byId = (a, b) => (a.peer_id < b.peer_id ? -1 : a.peer_id > b.peer_id ? 1 : 0);", "const byId = (a, b) => a.peer_id.localeCompare(b.peer_id);"]] },
  { id: 't10', description: 'the canonical form does not sort nested keys by code unit', file: R, edits: [["Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])", "Object.keys(v).sort((a, b) => a.localeCompare(b)).map((k) => [k, sortKeys(v[k])])"]] },
  { id: 's5', description: 'a record that has transmitted does not outrank a better claim', file: R, edits: [["  if (sent.length) return sent[0];\n", ""]] },
  { id: 's6', description: 'among records that have transmitted, the highest instance id is named', file: R, edits: [["if (sent.length) return sent[0];", "if (sent.length) return sent[sent.length - 1];"]] },
  { id: 's10', description: 'a peer that is not chosen transmits anyway', file: R, edits: [["    if (winner && winner.peer_id !== this.id) {", "    if (false) {"]] },
  { id: 's11', description: 'a peer that is not chosen does not record who it yields to', file: R, edits: [["      rec.superseded_by = winner.peer_id;\n", ""]] },
  { id: 's12', description: 'the reason for yielding is always not_selected', file: R, edits: [["winner.state === 'transmitted' ? 'transmitted_elsewhere' : 'not_selected'", "'not_selected'"]] },
  { id: 's13', description: 'the reason for yielding is always transmitted_elsewhere', file: R, edits: [["winner.state === 'transmitted' ? 'transmitted_elsewhere' : 'not_selected'", "'transmitted_elsewhere'"]] },
  { id: 's14', description: 'a peer that yielded is decided again', file: R, edits: [["    if (rec.state === 'superseded') return { transmitted: false, reason: rec.superseded_reason };\n", ""]] },
  { id: 's15', description: 'a peer that yielded is not marked superseded', file: R, edits: [["      rec.state = 'superseded';\n", ""]] },
  { id: 's16', description: 'a peer that has transmitted transmits again', file: R, edits: [["    if (rec.state === 'transmitted') return { transmitted: false, reason: 'already_transmitted' };\n", ""]] },
  { id: 's17', description: 'a transmission is not logged', file: R, edits: [["    this.world.rf.push({ peer: this.id, key, via });\n", ""]] },
  { id: 's18', description: 'a transmission is logged for the wrong peer', file: R, edits: [["this.world.rf.push({ peer: this.id, key, via });", "this.world.rf.push({ peer: 'peer-a', key, via });"]] },
  { id: 's19', description: 'a transmission does not mark the record transmitted', file: R, edits: [["    rec.state = 'transmitted';\n    rec.transmissions = 1;", "    rec.transmissions = 1;"]] },
  { id: 's20', description: 'a transmission does not count itself', file: R, edits: [["    rec.transmissions = 1;\n", ""]] },
  { id: 's21', description: 'a transmission is not published', file: R, edits: [["    rec.transmissions = 1;\n    this.touch(rec);", "    rec.transmissions = 1;"]] },
  { id: 's22', description: 'a yielding is not published', file: R, edits: [["      rec.superseded_reason = winner.state === 'transmitted' ? 'transmitted_elsewhere' : 'not_selected';\n      this.touch(rec);", "      rec.superseded_reason = winner.state === 'transmitted' ? 'transmitted_elsewhere' : 'not_selected';"]] },
  { id: 's23', description: 'the Companion is never the origin', file: R, edits: [["if (this.companions.has(this.companionOf.get(keyOf(rec)))) return 'companion';", "if (false) return 'companion';"]] },
  { id: 's24', description: 'any Companion held counts as the assigned one', file: R, edits: [["if (companion !== undefined && this.companions.has(companion)) return TIERS.companion;", "if (this.companions.size > 0) return TIERS.companion;"]] },
  { id: 's25', description: 'a peer holding only a gateway has no tier', file: R, edits: [["return this.gateways.size > 0 ? TIERS.gateway : TIERS.none;", "return TIERS.none;"]] },
  { id: 's26', description: 'a peer with no origin is given the gateway tier', file: R, edits: [["return this.gateways.size > 0 ? TIERS.gateway : TIERS.none;", "return TIERS.gateway;"]] },
  { id: 's27', description: 'an origin change does not decide again', file: R, edits: [["      if (this.dispatch(key).transmitted) sent.push(rec.client_attempt_id);\n    }\n    return sent;\n  }\n\n  /** Keeps", "    }\n    return sent;\n  }\n\n  /** Keeps"]] },
  { id: 's31', description: 'federation does not make a peer decide again', file: R, edits: [["    for (const i of ids) sent[i] = this.peers[i].reconcile();", "    for (const i of ids) sent[i] = [];"]] },
  { id: 's32', description: 'a decision after federation covers only the first attempt', file: R, edits: [["    for (const key of [...this.records.keys()]) if (this.own(key) && this.dispatch(key).transmitted) sent.push(this.own(key).client_attempt_id);", "    for (const key of [...this.records.keys()].slice(0, 1)) if (this.own(key) && this.dispatch(key).transmitted) sent.push(this.own(key).client_attempt_id);"]] },
  { id: 's33', description: 'a peer that only holds a copy is not told so', file: R, edits: [["reason: this.others(key).length ? 'remote_copy' : 'unknown_attempt'", "reason: 'unknown_attempt'"]] },
  { id: 's34', description: 'a peer that never heard of the attempt says it holds a copy', file: R, edits: [["reason: this.others(key).length ? 'remote_copy' : 'unknown_attempt'", "reason: 'remote_copy'"]] },
  // federation
  { id: 'fe1', description: 'a lower revision replaces a higher one', file: R, edits: [["(r.rev ?? 0) > (held.rev ?? 0)", "(r.rev ?? 0) < (held.rev ?? 0)"]] },
  { id: 'fe2', description: 'a copy never replaces an earlier copy', file: R, edits: [["if (!held || (r.rev ?? 0) > (held.rev ?? 0)) this.put(", "if (!held) this.put("]] },
  { id: 'fe3', description: 'a peer\'s own record is replaced by a copy of it', file: R, edits: [["      if (r.peer_id === this.id) continue;\n", ""]] },
  { id: 'fe4', description: 'a copy is stored with the other fields dropped', file: R, edits: [["this.put(JSON.parse(JSON.stringify(r)));", "this.put({ contract: r.contract, deployment_id: r.deployment_id, identity_id: r.identity_id, client_attempt_id: r.client_attempt_id, body_digest: r.body_digest, peer_id: r.peer_id, state: r.state, tier: r.tier, transmissions: r.transmissions, rev: r.rev });"]] },
  { id: 'fe6', description: 'a copy shares its record with the peer that made it', file: R, edits: [["this.put(JSON.parse(JSON.stringify(r)));", "this.put(r);"]] },
  { id: 'fe7', description: 'a cut link still delivers', file: R, edits: [["  cut(a, b) { this.links.delete(linkKey(a, b)); }", "  cut(a, b) { }"]] },
  { id: 'fe8', description: 'a healed link does not deliver', file: R, edits: [["  heal(a, b) { this.links.add(linkKey(a, b)); }", "  heal(a, b) { }"]] },
  { id: 'fe9', description: 'a peer does not hand on the copies it holds', file: R, edits: [["  snapshot() { return [...this.records.values()].flatMap((m) => [...m.values()])", "  snapshot() { return [...this.records.values()].flatMap((m) => [...m.values()].filter((r) => r.peer_id === this.id))"]] },
  { id: 'fe10', description: 'federation delivers one way only', file: R, edits: [["for (const a of ids) for (const b of ids) if (a !== b && this.links.has(linkKey(a, b)))", "for (const a of ids) for (const b of ids) if (a < b && this.links.has(linkKey(a, b)))"]] },
  { id: 'fe11', description: 'a link joins any two peers whatever their names', file: R, edits: [["const linkKey = (a, b) => [a, b].sort().join('|');", "const linkKey = (a, b) => `${a}|${b}`;"]] },
  { id: 'fe12', description: 'an inert peer decides after federation', file: R, edits: [["    if (this.inert) return sent;\n", ""]] },
  { id: 'fe13', description: 'the number of records delivered is not counted', file: R, edits: [["delivered += snaps[a].length;", "delivered += 0;"]] },
  // views
  { id: 'v1', description: 'the view counts only the peer\'s own transmissions', file: R, edits: [["(n, r) => n + r.transmissions, 0)", "(n, r) => n + (r === this.own(key) ? r.transmissions : 0), 0)"]] },
  { id: 'v2', description: 'the view never reports a duplicate', file: R, edits: [["duplicate_transmission: all.filter((r) => r.transmissions > 0).length > 1,", "duplicate_transmission: false,"]] },
  { id: 'v3', description: 'the view reports a duplicate for any two records', file: R, edits: [["duplicate_transmission: all.filter((r) => r.transmissions > 0).length > 1,", "duplicate_transmission: all.length > 1,"]] },
  { id: 'v4', description: 'a record in an unknown state is shown as queued', file: R, edits: [[" || all.some((r) => !KNOWN_STATES.includes(r.state))) status = 'unknown';", ") status = 'unknown';"]] },
  { id: 'v5', description: 'a conflicted attempt is shown as failed', file: R, edits: [["else if (all.some((r) => r.state === 'conflicted') ||", "else if (all.some((r) => r.state === 'failed') ||"]] },
  { id: 'v6', description: 'an attempt another peer transmitted is shown as queued', file: R, edits: [["if (all.some((r) => r.state === 'transmitted')) status = 'transmitted';", "if (mine?.state === 'transmitted') status = 'transmitted';"]] },
  { id: 'v7', description: 'the view of a copy says it is the peer\'s own', file: R, edits: [["served_from: mine ? 'own' : 'remote',", "served_from: 'own',"]] },
  { id: 'v8', description: 'the view of a peer that yielded does not say to whom', file: R, edits: [["      ...(mine?.superseded_by ? { superseded_by: mine.superseded_by } : {}),\n", ""]] },
  { id: 'v9', description: 'the view of a peer shows the state of another peer\'s record', file: R, edits: [["const primary = mine ?? all.find((r) => r.state === 'transmitted') ?? all[0];", "const primary = all.find((r) => r.state === 'transmitted') ?? mine ?? all[0];"]] },
  { id: 'v10', description: 'a peer with no record has a view', file: R, edits: [["    if (!all.length) return null;\n", ""]] },
  // compatibility
  { id: 'c1', description: 'another major version is read', file: R, edits: [["if (!a || !b || a.major !== b.major) return false;", "if (!a || !b) return false;"]] },
  { id: 'c2', description: 'two different drafts are compatible', file: R, edits: [["if (a.draft !== null || b.draft !== null) return a.text === b.text;", "if (a.draft !== null || b.draft !== null) return a.major === b.major;"]] },
  { id: 'c3', description: 'a draft is compatible with a release', file: R, edits: [["if (a.draft !== null || b.draft !== null) return a.text === b.text;", "if (a.draft !== null && b.draft !== null) return a.text === b.text;"]] },
  { id: 'c4', description: 'a different minor version is not read', file: R, edits: [["  return true;\n}\nconst contractOf", "  return a.minor === b.minor;\n}\nconst contractOf"]] },
  { id: 'c5', description: 'a version that does not parse is read', file: R, edits: [["if (!a || !b || a.major !== b.major) return false;", "if (!a || !b) return true;"]] },
  { id: 'c6', description: 'a record of an incompatible peer is ignored', file: R, edits: [["    if (others.some((r) => !compatible(this.version, versionOf(r.contract)))) return { transmitted: false, reason: 'incompatible_peer' };\n", ""]] },
  { id: 'c7', description: 'a record in an unknown state is ignored', file: R, edits: [["    if (others.some((r) => !KNOWN_STATES.includes(r.state))) return { transmitted: false, reason: 'unknown_remote_state' };\n", ""]] },
  { id: 'c8', description: 'a record in an unknown state makes the peer yield', file: R, edits: [["    if (others.some((r) => !KNOWN_STATES.includes(r.state))) return { transmitted: false, reason: 'unknown_remote_state' };", "    if (others.some((r) => !KNOWN_STATES.includes(r.state))) { rec.state = 'superseded'; rec.superseded_reason = 'unknown_remote_state'; return { transmitted: false, reason: 'unknown_remote_state' }; }"]] },
  { id: 'c9', description: 'a record of an incompatible peer makes the peer yield', file: R, edits: [["    if (others.some((r) => !compatible(this.version, versionOf(r.contract)))) return { transmitted: false, reason: 'incompatible_peer' };", "    if (others.some((r) => !compatible(this.version, versionOf(r.contract)))) { rec.state = 'superseded'; rec.superseded_reason = 'incompatible_peer'; return { transmitted: false, reason: 'incompatible_peer' }; }"]] },
  { id: 'c10', description: 'the version of a peer is not named in its record', file: R, edits: [["contract: contractOf(this.version), deployment_id", "contract: contractOf(CONTRACT_VERSION), deployment_id"]] },
  { id: 'c11', description: 'the contract name is not removed from a version', file: R, edits: [["contract.replace(/^mecon-cross-peer-sends\\//, '')", "contract"]] },
  // the validator
  { id: 'vd1', description: 'a step that asserts nothing is accepted', file: V, edits: [["if (!ACTION_ONLY.has(st.do)) errors.push(`${at(i, st)}: a step that asserts nothing`);", ""]] },
  { id: 'vd2', description: 'a case that ends on no assertion is accepted', file: V, edits: [["if (!c.steps[c.steps.length - 1].expect) errors.push(", "if (false) errors.push("]] },
  { id: 'vd3', description: 'a case that never reads the radio log is accepted', file: V, edits: [["if (!c.steps.some((s) => s.do === 'rf')) errors.push(", "if (false) errors.push("]] },
  { id: 'vd4', description: 'a duplicate transmission is accepted in any case', file: V, edits: [["for (const [key, n] of counts) if (n > 1 && ![...allowed]", "for (const [key, n] of counts) if (false && ![...allowed]"]] },
  { id: 'vd5', description: 'a named duplicate is matched by the tail of the attempt id', file: V, edits: [["key.endsWith(`/${a}`)", "key.endsWith(a)"]] },
  { id: 'vd6', description: 'a duplicate is allowed once any attempt is named', file: V, edits: [["![...allowed].some((a) => key.endsWith(`/${a}`))", "allowed.size === 0"]] },
  { id: 'vd7', description: 'a case may allow a duplicate it never shows', file: V, edits: [["if (c.allow_duplicate && !c.steps.some((s) => s.do === 'rf' && s.expect?.count > 1)) fail(", "if (false) fail("]] },
  { id: 'vd8', description: 'an expectation that does not hold is accepted', file: V, edits: [["} else if (!subset(st.expect, r)) errors.push(", "} else if (false) errors.push("]] },
  { id: 'vd9', description: 'an unknown step is accepted', file: V, edits: [["default: errors.push(`${at(i, st)}: unknown step`); return;", "default: r = {}; break;"]] },
  { id: 'vd10', description: 'a rule that does not exist may be cited', file: V, edits: [["if (!ruleIds.has(r)) fail(`${c.id} cites a rule that does not exist: ${r}`);", ""]] },
  { id: 'vd11', description: 'a rule no case cites is accepted', file: V, edits: [["for (const r of ruleIds) if (!cited.has(r)) fail(", "for (const r of ruleIds) if (false) fail("]] },
  { id: 'vd12', description: 'a state no case asserts is accepted', file: V, edits: [["for (const s of profile.states) if (!asserted.states.has(s)) fail(", "for (const s of profile.states) if (false) fail("]] },
  { id: 'vd13', description: 'a reason no case asserts is accepted', file: V, edits: [["for (const s of profile.no_transmit_reasons) if (!asserted.reasons.has(s)) fail(", "for (const s of profile.no_transmit_reasons) if (false) fail("]] },
  { id: 'vd14', description: 'a case file that is not the profile\'s version is accepted', file: V, edits: [["if (doc.contract !== `mecon-cross-peer-sends/${profile.version}`) fail(", "if (false) fail("]] },
  { id: 'vd15', description: 'a repeated case id is accepted', file: V, edits: [["if (seen.has(c.id)) fail(`${c.id}: id repeats`);", ""]] },
  { id: 'vd16', description: 'a repeated rule id is accepted', file: V, edits: [["if (ruleIds.has(r.id)) fail(`rule id repeats: ${r.id}`);", ""]] },
  { id: 'vd17', description: 'a decision citing a missing rule is accepted', file: V, edits: [["if (!ruleIds.has(r)) fail(`decision ${d.id} cites a rule that does not exist: ${r}`);", ""]] },
  { id: 'vd18', description: 'a profile that differs from the reference tiers is accepted', file: V, edits: [["if (JSON.stringify(profile.tiers) !== JSON.stringify(TIERS)) fail(", "if (false) fail("]] },
  { id: 'vd19', description: 'a profile that differs from the reference states is accepted', file: V, edits: [["if (JSON.stringify(profile.states) !== JSON.stringify(KNOWN_STATES)) fail(", "if (false) fail("]] },
  { id: 'vd20', description: 'a profile that differs from the reference reasons is accepted', file: V, edits: [["if (JSON.stringify(profile.no_transmit_reasons) !== JSON.stringify(NO_TRANSMIT_REASONS)) fail(", "if (false) fail("]] },
  { id: 'vd21', description: 'a profile of another selection rule is accepted', file: V, edits: [["if (profile.selection_rule !== SELECTION_RULE) fail(", "if (false) fail("]] },
  { id: 'vd22', description: 'a profile of another version is accepted', file: V, edits: [["if (profile.version !== CONTRACT_VERSION) fail(", "if (false) fail("]] },
  { id: 'vd23', description: 'a profile that fails its schema is accepted', file: V, edits: [["if (!ajv.compile(readJson('profile.schema.json'))(profile)) { fail('profile.json does not match profile.schema.json'); return { checked, failures, cases: 0 }; }", ""]] },
  { id: 'vd24', description: 'a sibling contract that does not exist is accepted', file: V, edits: [["if (!existsSync(v)) fail(", "if (false) fail("]] },
  { id: 'vd26', description: 'a golden record the schema refuses is accepted', file: V, edits: [["if (!recValid(ex.record)) fail(", "if (false) fail("]] },
  { id: 'vd27', description: 'a record with new fields may be refused by the schema', file: V, edits: [["if (!recValid(ex.record_with_new_fields)) fail(", "if (false) fail("]] },
  { id: 'vd28', description: 'a record in a new state may be refused by the schema', file: V, edits: [["if (!recValid(ex.record_in_new_state)) fail(", "if (false) fail("]] },
  { id: 'vd29', description: 'a record the schema must refuse may be accepted', file: V, edits: [["if (recValid(doc)) fail(`the schema must refuse ${name}`);", ""]] },
  { id: 'vd30', description: 'a README that omits a file is accepted', file: V, edits: [["for (const f of allFiles) if (!readme.includes(`\\`${f}\\``)) fail(", "for (const f of allFiles) if (false) fail("]] },
  { id: 'vd31', description: 'a README that omits a rule is accepted', file: V, edits: [["for (const r of profile.rules) if (!readme.includes(`\\`${r.id}\\``)) fail(", "for (const r of profile.rules) if (false) fail("]] },
  { id: 'vd32', description: 'a README that omits a decision is accepted', file: V, edits: [["for (const d of profile.decisions) if (!readme.includes(`\\`${d.id}\\``)) fail(", "for (const d of profile.decisions) if (false) fail("]] },
  { id: 'vd33', description: 'a README with no open choices section is accepted', file: V, edits: [["if (!/## Open choices for the owner\\n\\n(None|\\|)/.test(readme)) fail(", "if (false) fail("]] },
  { id: 'vd34', description: 'an issue number is accepted', file: V, edits: [["if (/#\\d+/.test(text)) fail(", "if (false) fail("]] },
  { id: 'vd35', description: 'a private name is accepted', file: V, edits: [["if (PRIVATE_NAMES.test(text)) fail(", "if (false) fail("]] },
  { id: 'vd36', description: 'a host name that is not reserved is accepted', file: V, edits: [["&& !HOST_OK.test(h)) fail(", "&& false) fail("]] },
  { id: 'vd37', description: 'a literal token is accepted', file: V, edits: [["if (/Bearer (?!<token>)[A-Za-z0-9._~-]{8,}/.test(text)) fail(", "if (false) fail("]] },
  { id: 'vd38', description: 'the examples are not scanned', file: V, edits: [["  scan('fixtures/examples.json', JSON.stringify(ex), fail);\n", ""]] },
  { id: 'vd39', description: 'the profile is not scanned', file: V, edits: [["  scan('profile.json', JSON.stringify(profile), fail);\n", ""]] },
  { id: 'vd40', description: 'the case files are not scanned', file: V, edits: [["    scan(`cases/${f}`, JSON.stringify(doc), fail);\n", ""]] },
  { id: 'vd41', description: 'a case file that fails its schema is accepted', file: V, edits: [["if (!caseSchema(doc)) { fail(`cases/${f}: ${JSON.stringify(caseSchema.errors)}`); continue; }", ""]] },
  { id: 'vd42', description: 'no case that asserts the conflict answer is accepted', file: V, edits: [["if (!asserted.status.has('conflict')) fail(", "if (false) fail("]] },
  { id: 'vd43', description: 'a transmission through each origin need not be asserted', file: V, edits: [["for (const s of ['companion', 'gateway']) if (!asserted.vias.has(s)) fail(", "for (const s of ['companion', 'gateway']) if (false) fail("]] },
  { id: 'vd44', description: 'a case replay that crashes is accepted', file: V, edits: [["replayed = [`${c.id}: the replay crashed: ${err.message}`];", "replayed = [];"]] },
];

// On a pull request (MUTATION_BASE set) only the mutants on changed lines run; otherwise every mutant does.
const SELECTED = selectChanged(MUTANTS, {
  fileOf: (m) => repoPath(m.file, ROOT),
  patternsOf: (m) => m.edits.map(([from]) => from),
  always: ['scripts/mutation-cross-peer-sends.mjs', 'cross-peer-sends-check.test.mjs'].map((p) => repoPath(p, ROOT)),
});
if (SELECTED.length === 0) { console.log('no mutants in the changed code; nothing to run'); process.exit(0); }

const WORKERS = Number(process.env.MUTATION_WORKERS ?? 4);

/** Runs the test file in a directory; returns the names of the tests that failed. */
const runTests = (cwd) => new Promise((done) => {
  const child = spawn('node', ['--test', '--test-reporter=spec', 'cross-peer-sends-check.test.mjs'], { cwd });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 300000);
  child.on('close', (status, signal) => {
    clearTimeout(timer);
    const named = [...new Set([...out.matchAll(/^✖ (.+?) \(/gm)].map((m) => m[1]))].filter((n) => n !== 'failing tests:');
    done({ status, signal, named, out });
  });
});

// Each worker owns a copy of the contracts directory, so the real files are never edited and a killed run leaves nothing behind.
const copies = Array.from({ length: WORKERS }, (_, k) => {
  const dir = mkdtempSync(join(tmpdir(), `mut-cps-${k}-`));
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
    const r = await runTests(dir);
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
