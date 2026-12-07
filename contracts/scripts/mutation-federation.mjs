#!/usr/bin/env node
/**
 * Mutation check for the federation contract checks: the fake peers and world
 * (federation-reference.mjs) and the validator (validate-federation.mjs). A fake that no case catches
 * when broken proves nothing, so each rule of the fake and each check of the validator is broken once.
 * Run from contracts/:   node scripts/mutation-cross-peer-sends.mjs
 *
 * It runs the unmutated tests first as a control and aborts if they fail. Each mutant then breaks one rule in the
 * source (the pattern must occur exactly once), in a private copy of this directory, and runs `node --test federation-check.test.mjs`. A mutant counts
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
const R = 'federation-reference.mjs';
const V = 'validate-federation.mjs';

/** @type {Array<{id:string, description:string, file:string, edits:Array<[string,string]>}>} */
const mk = (file) => (id, description, from, to) => ({ id, description, file, edits: [[from, to]] });
const r = mk(R);
const v = mk(V);
/** A check of the validator that is switched off: `if (cond) fail(` becomes `if (false) fail(`. */
const off = (id, description, cond) => v(id, description, `if (${cond}) fail(`, 'if (false) fail(');
const MUTANTS = [
  // constants and tables
  r('k1', 'the isolation bound is 3601 seconds', 'export const STALE_AUTHZ_S = 3600;', 'export const STALE_AUTHZ_S = 3601;'),
  r('k2', 'the clock skew is 301 seconds', 'export const SKEW_S = 300;', 'export const SKEW_S = 301;'),
  r('k3', 'a nonce is remembered for the skew, not twice it', 'export const NONCE_TTL_S = 2 * SKEW_S;', 'export const NONCE_TTL_S = SKEW_S;'),
  r('k4', 'a page holds 50 events by default', 'export const PAGE_DEFAULT = 100;', 'export const PAGE_DEFAULT = 50;'),
  r('k5', 'a page may hold 501 events', 'export const PAGE_MAX = 500;', 'export const PAGE_MAX = 501;'),
  r('k6', 'a revocation may be tombstoned', "revocation: { merge: 'grow_only', tombstone: false }", "revocation: { merge: 'grow_only', tombstone: true }"),
  r('k7', 'an attempt record may be tombstoned', "attempt: { merge: 'single_writer_rev', tombstone: false }", "attempt: { merge: 'single_writer_rev', tombstone: true }"),
  r('k8', 'the registry states run the other way', "order: ['active', 'retiring', 'retired']", "order: ['retired', 'retiring', 'active']"),
  r('k9', 'a credential is final when it is active', "credential: { merge: 'sticky', terminal: 'revoked', tombstone: true }", "credential: { merge: 'sticky', terminal: 'active', tombstone: true }"),
  r('k10', 'a message cannot be tombstoned', "message: { merge: 'immutable', tombstone: true }", "message: { merge: 'immutable', tombstone: false }"),
  r('k11', 'a user is merged by the lowest stamp', "user: { merge: 'lww', tombstone: true }", "user: { merge: 'grow_only', tombstone: true }"),
  r('k15', 'the sessions of an instance are federated', "export const NOT_FEDERATED = ['session', ", "export const NOT_FEDERATED = ["),
  r('k16', 'the grant operations leave out the exchanged send', "export const GRANT_OPS = ['issue_grant', 'accept_grant', 'exchanged_send'];", "export const GRANT_OPS = ['issue_grant', 'accept_grant'];"),
  r('k17', 'the instance id pattern allows dots', 'export const INSTANCE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;', 'export const INSTANCE_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;'),
  r('k18', 'the signature does not cover the payload', "export const sign = (label, payload) => `sig:${sha(pub(label) + canon(payload)).slice(0, 32)}`;", "export const sign = (label, payload) => `sig:${sha(pub(label)).slice(0, 32)}`;"),
  r('k19', 'a verifier accepts any string', "export const verify = (publicKey, payload, sig) => typeof sig === 'string' && sig ===", "export const verify = (publicKey, payload, sig) => typeof sig === 'string' ||"),
  // the stamp and the merge rules
  r('s1', 'the stamp is lowest-clock-first', 'export const cmpStamp = (a, b) => (a.lamport - b.lamport) ||', 'export const cmpStamp = (a, b) => (b.lamport - a.lamport) ||'),
  r('s2', 'the stamp ignores the clock', 'export const cmpStamp = (a, b) => (a.lamport - b.lamport) || cmpStr', 'export const cmpStamp = (a, b) => cmpStr'),
  r('s3', 'the stamp breaks a tie by the lowest origin', '|| cmpStr(a.origin, b.origin) || (a.origin_seq - b.origin_seq);', '|| cmpStr(b.origin, a.origin) || (a.origin_seq - b.origin_seq);'),
  r('s4', 'the stamp breaks a tie by the lowest sequence', 'cmpStr(a.origin, b.origin) || (a.origin_seq - b.origin_seq);', 'cmpStr(a.origin, b.origin) || (b.origin_seq - a.origin_seq);'),
  r('s5', 'the string order is reversed', 'const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);', 'const cmpStr = (a, b) => (a < b ? 1 : a > b ? -1 : 0);'),
  r('s6', 'the higher stamp loses', 'const hi = (x, y) => (cmpStamp(x, y) >= 0 ? x : y);', 'const hi = (x, y) => (cmpStamp(x, y) < 0 ? x : y);'),
  r('s7', 'the lowest stamp loses', 'const lo = (x, y) => (cmpStamp(x, y) <= 0 ? x : y);', 'const lo = (x, y) => (cmpStamp(x, y) > 0 ? x : y);'),
  r('s8', 'a revocation keeps the higher stamp', "case 'grow_only': return lo(a, b);", "case 'grow_only': return hi(a, b);"),
  r('s9', 'a revoked record loses to a later one', 'if (ta !== tb) return ta ? a : b;', 'if (ta !== tb) return ta ? b : a;'),
  r('s10', 'among revoked records the highest stamp stays', 'return ta ? lo(a, b) : hi(a, b);', 'return ta ? hi(a, b) : hi(a, b);'),
  r('s11', 'among live records the lowest stamp stays', 'return ta ? lo(a, b) : hi(a, b);', 'return ta ? lo(a, b) : lo(a, b);'),
  r('s12', 'the first record is judged terminal by the wrong test', 'const ta = a.data?.state === rule.terminal;', 'const ta = a.data?.state !== rule.terminal;'),
  r('s13', 'the second record is judged terminal by the wrong test', 'const tb = b.data?.state === rule.terminal;', 'const tb = b.data?.state !== rule.terminal;'),
  r('s14', 'a message is ordered by the sequence before the origin', "return (cmpStr(a.origin, b.origin) || (a.origin_seq - b.origin_seq)) <= 0 ? a : b;", "return ((a.origin_seq - b.origin_seq) || cmpStr(a.origin, b.origin)) <= 0 ? a : b;"),
  r('s15', 'a message keeps the highest origin', "return (cmpStr(a.origin, b.origin) || (a.origin_seq - b.origin_seq)) <= 0 ? a : b;", "return (cmpStr(a.origin, b.origin) || (a.origin_seq - b.origin_seq)) >= 0 ? a : b;"),
  r('s16', 'an attempt keeps the lower revision', 'a.data.rev !== b.data.rev ? (a.data.rev > b.data.rev ? a : b)', 'a.data.rev !== b.data.rev ? (a.data.rev < b.data.rev ? a : b)'),
  r('s17', 'two records of one revision keep the lower stamp', ': hi(a, b);\n    case \'monotone\'', ': lo(a, b);\n    case \'monotone\''),
  r('s18', 'the registry moves backwards', 'return ra !== rb ? (ra > rb ? a : b) : hi(a, b);', 'return ra !== rb ? (ra > rb ? b : a) : hi(a, b);'),
  r('s19', 'two registry records of one state keep the lower stamp', 'return ra !== rb ? (ra > rb ? a : b) : hi(a, b);', 'return ra !== rb ? (ra > rb ? a : b) : lo(a, b);'),
  // the fold
  r('fo1', 'the registry is read from every kind', "if (e.kind !== 'peer' || !OPS.includes(e.op)) continue;", "if (!OPS.includes(e.op)) continue;"),
  r('fo2', 'a retiring record sets no final sequence', "if (e.data?.state !== 'active' && Number.isInteger(e.data?.final_seq))", "if (e.data?.state === 'retired' && Number.isInteger(e.data?.final_seq))"),
  r('fo3', 'the event at the final sequence is excluded', 'e.origin_seq > finals.get(e.origin)', 'e.origin_seq >= finals.get(e.origin)'),
  r('fo4', 'events past the final sequence are applied', 'if (finals.has(e.origin) && e.origin_seq > finals.get(e.origin)) { excluded++; continue; }', ''),
  r('fo5', 'an operation the peer does not know is applied', "if (!ruleOf(e.kind) || !OPS.includes(e.op)) { held++; continue; }", "if (!ruleOf(e.kind)) { held++; continue; }"),
  r('fo6', 'a held event is not counted', 'held++; continue;', 'continue;'),
  r('fo7', 'the entities are not put in an order', '[...groups].sort((x, y) => cmpStr(x[0], y[0]))', '[...groups]'),
  r('fo8', 'a tombstone is not final', "const tombs = list.filter((e) => e.op === 'tombstone');", "const tombs = [];"),
  r('fo9', 'the latest tombstone is kept', 'tombs.reduce((a, b) => (cmpStamp(a, b) <= 0 ? a : b))', 'tombs.reduce((a, b) => (cmpStamp(a, b) >= 0 ? a : b))'),
  r('fo10', 'puts are not reduced by the rule of the kind', 'list.filter((e) => e.op === \'put\').reduce((a, b) => better(rule, a, b), null)', 'list.filter((e) => e.op === \'put\')[0]'),
  r('fo11', 'the digest leaves out the winner', 'v.deleted, v.event.id]', 'v.deleted]'),
  r('fo12', 'a peer is its own other', 'filter((i) => i !== this.id &&', 'filter((i) => true &&'),
  // accepting an event
  r('a1', 'an event of another version is read', "if (!v || !compatible(this.version, v)) return 'incompatible_version';\n    if (ev.deployment_id", "if (!v) return 'incompatible_version';\n    if (ev.deployment_id"),
  r('a2', 'an event of another Deployment is taken', "if (ev.deployment_id !== this.deployment_id) return 'foreign_deployment';", ''),
  r('a3', 'a sequence of zero is taken', 'ev.origin_seq >= 1', 'ev.origin_seq >= 0'),
  r('a4', 'a fractional sequence is taken', 'Number.isInteger(ev.origin_seq) && ev.origin_seq >= 1', 'ev.origin_seq >= 1'),
  r('a5', 'an origin that is not an instance id is taken', 'INSTANCE_ID_PATTERN.test(ev.origin) && Number.isInteger', 'true && Number.isInteger'),
  r('a6', 'an empty entity id is taken', 'ev.entity_id.length > 0', 'true'),
  r('a7', 'an event with no operation is taken', "typeof ev.op === 'string' &&", ''),
  r('a8', 'a negative clock is taken', 'ev.lamport >= 0;', 'ev.lamport >= -5;'),
  r('a9', 'an id that is not the origin and sequence is taken', "if (!shapeOk || ev.id !== `${ev.origin}:${ev.origin_seq}`) return 'bad_event';", "if (!shapeOk) return 'bad_event';"),
  r('a10', 'an origin nobody knows is taken', "if (!this.knownInstance(ev.origin)) return 'unknown_origin';", ''),
  r('a11', 'a kind that never leaves its instance is taken', "if (NOT_FEDERATED.includes(ev.kind)) return 'not_federated';", ''),
  r('a12', 'a secret is taken', "if (hasSecret(ev.data)) return 'secret_field';", ''),
  r('a14', 'an event with an id already held is replaced', "return digestOf(had) === digestOf(ev) ? 'duplicate' : 'event_conflict';", "return 'duplicate';"),
  r('a15', 'an event that is held again is refused as a conflict', "return digestOf(had) === digestOf(ev) ? 'duplicate' : 'event_conflict';", "return 'event_conflict';"),
  r('a16', 'an unknown operation is applied', 'const understood = rule !== undefined && OPS.includes(ev.op);', 'const understood = rule !== undefined;'),
  r('a17', 'an unknown kind is applied', 'const understood = rule !== undefined && OPS.includes(ev.op);', 'const understood = OPS.includes(ev.op);'),
  r('a18', 'a tombstone is taken whatever the kind', "if (ev.op === 'tombstone' && !rule.tombstone) return 'tombstone_not_allowed';", ''),
  r('a19', 'an attempt may be written by another origin', 'ev.data?.peer_id === ev.origin && ev.entity_id', 'true && ev.entity_id'),
  r('a20', 'an attempt may sit under another entity id', '&& ev.entity_id === `${attemptKey(ev.data)}/${ev.origin}`))', '))'),
  r('a21', 'a registry event is not checked', "if (ev.kind === 'peer') { const r = this.checkRegistryEvent(ev); if (r) return r; }", ''),
  r('a22', 'the clock takes the last value it saw', 'this.lamport = Math.max(this.lamport, ev.lamport);', 'this.lamport = ev.lamport;'),
  r('a23', 'the clock ignores what it saw', 'this.lamport = Math.max(this.lamport, ev.lamport);', ''),
  r('a24', 'an event that is held is reported applied', "return understood ? 'applied' : 'held';", "return 'applied';"),
  r('a25', 'a held event is not stored', "    this.store(ev);\n    return understood", "    if (understood) this.store(ev);\n    return understood"),
  r('a26', 'an event is stored as the caller holds it', 'this.log.push(clone(ev));', 'this.log.push(ev);'),
  // the registry
  r('g1', 'a registry state that does not exist is taken', '!KINDS.peer.order.includes(d.state)', 'false'),
  r('g2', 'a retiring record needs no confirmation', "if (!c || typeof c.by !== 'string' || !c.by || !Number.isInteger(c.at) || c.action !== CONFIRMATION_ACTION) return 'confirmation_required';", ''),
  r('g3', 'a confirmation needs no administrator', "|| !c.by ||", '||'),
  r('g4', 'a confirmation needs no time', '|| !Number.isInteger(c.at)', ''),
  r('g5', 'a confirmation may name any action', '|| c.action !== CONFIRMATION_ACTION)', ')'),
  r('g6', 'a retiring record needs no final sequence', "if (!Number.isInteger(d.final_seq) || d.final_seq < 0) return 'bad_event';", ''),
  r('g7', 'a negative final sequence is taken', '|| d.final_seq < 0) return', '|| d.final_seq < -9) return'),
  r('g8', 'a retired record may name another acknowledging peer', 'd.acked_by === ev.origin &&', 'true &&'),
  r('g9', 'a peer may acknowledge its own retirement', '&& ev.origin !== ev.entity_id', ''),
  r('g10', 'an acknowledgement needs no sequence', '&& Number.isInteger(d.acked_seq) && d.acked_seq >= d.final_seq', ''),
  r('g11', 'an acknowledgement may fall short of the final sequence', 'd.acked_seq >= d.final_seq', 'd.acked_seq >= 0'),
  r('g12', 'an acknowledgement must exceed the final sequence', 'd.acked_seq >= d.final_seq', 'd.acked_seq > d.final_seq'),
  r('g13', 'an active record is checked for a confirmation', "if (d.state === 'active') return null;", ''),
  // making events, upgrading
  r('e1', 'a retiring peer may make events', "if (['retiring', 'retired'].includes(this.registryState(this.id))) return { status: 409, code: 'peer_retiring' };", ''),
  r('e2', 'only a retired peer is stopped', "['retiring', 'retired'].includes(", "['retired'].includes("),
  r('e3', 'a peer makes events at the clock it has', 'lamport: this.lamport + 1,', 'lamport: this.lamport,'),
  r('e4', 'a peer repeats a sequence', 'origin_seq: this.seq + 1, id: `${this.id}:${this.seq + 1}`', 'origin_seq: this.seq, id: `${this.id}:${this.seq}`'),
  r('e5', 'a refused event takes a sequence', "    if (out !== 'applied') return { status: 400, code: out };\n    this.seq += 1;", "    this.seq += 1;\n    if (out !== 'applied') return { status: 400, code: out };"),
  r('e6', 'a peer makes events of a kind it does not know', "if (!this.known.has(kind)) throw new Error(`this peer does not know the kind ${kind}`);", ''),
  r('e7', 'an upgrade does not teach the kind', "for (const k of kinds) if (!this.known.has(k)) this.known.set(k, { merge: 'lww', tombstone: true });\n    this.cache = null;", 'this.cache = null;'),
  r('e8', 'an upgrade leaves the state as it was', 'this.cache = null;\n    return { version: this.version, held: this.folded().held };', 'return { version: this.version, held: this.folded().held };'),
  r('e9', 'an upgrade does not change the version', 'if (version) this.version = version;', ''),
  // the log, cursors and snapshots
  r('l1', 'the cursor names no epoch', 'return m ? { epoch: +m[1], n: +m[2] } : null;', 'return m ? { epoch: this.epoch, n: +m[2] } : null;'),
  r('l2', 'a cursor is any text', "typeof c === 'string' && c.startsWith('cur_') ? /^(\\d+):(\\d+)$/.exec", "typeof c === 'string' ? /^(\\d+):(\\d+)$/.exec"),
  r('l3', 'a page of zero events is taken', 'limit < 1 ||', 'limit < 0 ||'),
  r('l4', 'a limit that is not a whole number is taken', '!Number.isInteger(limit) ||', ''),
  r('l5', 'a limit above the maximum is taken', '|| limit > PAGE_MAX)', ')'),
  r('l6', 'a page is the default whatever the limit', 'if (q.limit !== undefined) {', 'if (false) {'),
  r('l7', 'an expired cursor is bad rather than expired', "if (c.epoch !== this.epoch) return { status: 410, code: 'cursor_expired' };", "if (c.epoch !== this.epoch) return { status: 400, code: 'bad_cursor' };"),
  r('l8', 'an expired cursor is read', "        if (c.epoch !== this.epoch) return { status: 410, code: 'cursor_expired' };\n        if (c.n > this.log.length)", "        if (c.n > this.log.length)"),
  r('l9', 'a cursor at the end of the log is bad', 'if (c.n > this.log.length) return', 'if (c.n >= this.log.length) return'),
  r('l10', 'a cursor past the end is taken', "        if (c.n > this.log.length) return { status: 400, code: 'bad_cursor' };\n        n = c.n;", '        n = c.n;'),
  r('l11', 'a page says more when there is none', "has_more: n + events.length < this.log.length } };", "has_more: n + events.length <= this.log.length } };"),
  r('l12', 'a page never says more', "has_more: n + events.length < this.log.length } };", "has_more: false } };"),
  r('l13', 'a page starts at the beginning', 'const events = this.log.slice(n, n + limit).map(clone);', 'const events = this.log.slice(0, limit).map(clone);'),
  r('l14', 'the next cursor points at the start of the page', 'next_cursor: this.cursorOf(this.epoch, n + events.length)', 'next_cursor: this.cursorOf(this.epoch, n)'),
  r('l15', 'a snapshot token of another epoch is read', "if (+m[1] !== this.epoch) return { status: 410, code: 'cursor_expired' };", ''),
  r('l16', 'a snapshot of a log that is not there is taken', "if (at > this.log.length) return { status: 400, code: 'bad_cursor' };", ''),
  r('l17', 'a snapshot token is any text', "if (!m) return { status: 400, code: 'bad_cursor' };\n        if (+m[1]", "if (!m) return { status: 400, code: 'bad_cursor' };\n        if (false && +m[1]"),
  r('l18', 'a snapshot page starts at the beginning', 'const page = entries.slice(offset, offset + limit).map(clone);', 'const page = entries.slice(0, limit).map(clone);'),
  r('l19', 'a snapshot says more when there is none', 'const more = offset + page.length < entries.length;', 'const more = offset + page.length <= entries.length;'),
  r('l20', 'a snapshot carries no count of the origins', 'for (const o of Object.keys(seen)) { let h = this.floor[o] ?? 0; while (seen[o].has(h + 1)) h += 1; vector[o] = h; }', ''),
  r('l21', 'a snapshot counts past a gap', 'while (seen[o].has(h + 1)) h += 1;', 'while (seen[o].has(h + 1) || seen[o].has(h + 2)) h += 1;'),
  r('l22', 'a snapshot counts from nothing', 'let h = this.floor[o] ?? 0;', 'let h = 0;'),
  r('l23', 'a snapshot points at the start of the log', 'resume_cursor: this.cursorOf(this.epoch, at)', 'resume_cursor: this.cursorOf(this.epoch, 0)'),
  r('l24', 'a snapshot is of the log as it is, not as it was asked', 'const prefix = this.log.slice(0, at);', 'const prefix = this.log;'),
  r('l25', 'a snapshot keeps every event', 'return prefix.filter((e) => keep.has(e.id) || !this.known.has(e.kind) || !OPS.includes(e.op));', 'return prefix;'),
  r('l26', 'a snapshot drops the held events', 'keep.has(e.id) || !this.known.has(e.kind) || !OPS.includes(e.op)', 'keep.has(e.id)'),
  r('l27', 'a snapshot drops the unknown operations', 'keep.has(e.id) || !this.known.has(e.kind) || !OPS.includes(e.op)', 'keep.has(e.id) || !this.known.has(e.kind)'),
  r('l29', 'a snapshot drops the tombstones', 'for (const v of f.state.values()) keep.add(v.event.id);', 'for (const v of f.state.values()) if (!v.deleted) keep.add(v.event.id);'),
  r('l30', 'a compaction keeps the epoch', 'this.epoch += 1;', ''),
  r('l31', 'a compaction forgets the count of the origins', 'this.floor = keepSeen;', 'this.floor = {};'),
  r('l32', 'a compaction does not rebuild the index', 'this.index = new Map(entries.map((e) => [e.id, e]));', ''),
  r('l33', 'a compaction does not rebuild the log', 'this.log = entries;', ''),
  r('l35', 'the count of an origin skips an event', 'while (s?.has(n + 1)) n += 1;', 'while (s?.has(n + 1) || s?.has(n + 2)) n += 1;'),
  r('l36', 'the count starts at one', 'let n = this.floor[origin] ?? 0;\n    const s', 'let n = this.floor[origin] ?? 1;\n    const s'),
  r('l37', 'the count ignores the floor', 'let n = this.floor[origin] ?? 0;\n    const s', 'let n = 0;\n    const s'),
  // authentication
  r('u1', 'the sender names itself by another name', 'instance_id: opt.as ?? this.id,', 'instance_id: this.id,'),
  r('u2', 'the audience is not the peer asked', 'audience: opt.audience ?? to,', 'audience: to,'),
  r('u3', 'the timestamp is not the clock', 'timestamp: this.world.now + (opt.skew ?? 0),', 'timestamp: this.world.now,'),
  r('u4', 'the nonce repeats', 'nonce: opt.nonce ?? `${this.id}-${this.nonceCounter}`', 'nonce: opt.nonce ?? `${this.id}-1`'),
  r('u5', 'the signature is made with the key the sender names', 'return { ...auth, signature: sign(opt.key ?? this.keyLabel, auth) };', 'return { ...auth, signature: sign(this.keyLabel, auth) };'),
  r('u6', 'a request with no authentication is served', "if (!a) return refuse(401, 'unauthenticated');", ''),
  r('u7', 'a peer of another Deployment is served', "if (a.deployment_id !== this.deployment_id) return refuse(403, 'foreign_deployment');", ''),
  r('u8', 'a request of another version is served', "if (!v || !compatible(this.version, v)) return refuse(426, 'incompatible_version');", ''),
  r('u9', 'an instance the catalogue does not list is served', "if (key === undefined) return refuse(403, 'unknown_instance');", ''),
  r('u10', 'a revoked instance is served', "if (this.catalogue.revoked.has(a.instance_id)) return refuse(403, 'instance_revoked');", ''),
  r('u11', 'a signature is not checked', 'if (!verify(pub(key), signed, signature) ||', 'if (false ||'),
  r('u12', 'the path is not checked against the one signed', '|| a.path !== req.path ||', '||'),
  r('u13', 'the method is not checked', "|| a.method !== 'GET') return refuse(401, 'bad_signature');", ') return refuse(401, \'bad_signature\');'),
  r('u14', 'a request for another peer is served', "if (a.audience !== this.id) return refuse(403, 'wrong_audience');", ''),
  r('u15', 'a timestamp is not checked', "if (!Number.isInteger(a.timestamp) || Math.abs(a.timestamp - this.world.now) > SKEW_S) return refuse(401, 'stale_timestamp');", ''),
  r('u16', 'a timestamp 300 seconds off is refused', 'Math.abs(a.timestamp - this.world.now) > SKEW_S', 'Math.abs(a.timestamp - this.world.now) >= SKEW_S'),
  r('u17', 'a timestamp in the future is taken', 'Math.abs(a.timestamp - this.world.now) > SKEW_S', '(this.world.now - a.timestamp) > SKEW_S'),
  r('u18', 'a nonce is never forgotten', 'if (this.world.now - t > NONCE_TTL_S) this.nonces.delete(n);', ''),
  r('u19', 'a nonce is forgotten at its lifetime', 'this.world.now - t > NONCE_TTL_S', 'this.world.now - t >= NONCE_TTL_S'),
  r('u20', 'a nonce is shared by all senders', 'if (this.nonces.has(`${a.instance_id}/${a.nonce}`))', 'if ([...this.nonces.keys()].some((k) => k.endsWith(`/${a.nonce}`)))'),
  r('u21', 'a nonce may be used again', "    if (this.nonces.has(`${a.instance_id}/${a.nonce}`)) return refuse(401, 'replayed_nonce');\n", ''),
  r('u22', 'a nonce is not remembered', 'this.nonces.set(`${a.instance_id}/${a.nonce}`, this.world.now);', ''),
  r('u23', 'a retired peer is served the log', "if (this.registryState(a.instance_id) === 'retired') return respond(403,", "if (false) return respond(403,"),
  r('u24', 'a retired peer is not told it is retired', "{ retirement: clone(this.folded().peers.get(a.instance_id)) }, 'peer_retired');", "{}, 'peer_retired');"),
  r('u25', 'an answer is not signed by the answering instance', "out.proof = sign(this.keyLabel, {", "out.proof = sign('anyone', {"),
  r('u26', 'an answer is not bound to the request', 'audience: a?.instance_id, nonce: a?.nonce, status,', 'audience: a?.instance_id, nonce: 1, status,'),
  r('u27', 'an answer is not bound to its body', "body_digest: digestOf(body ?? null) });\n      return out;", "body_digest: digestOf(null) });\n      return out;"),
  r('u28', 'an unknown route is served', "const r = route ? this.handle(route, query) : { status: 400, code: 'bad_request' };", "const r = this.handle(route ?? 'events', query);"),
  r('u29', 'a revoked instance is asked', "if (this.catalogue.revoked.has(to)) return { status: 0, code: 'instance_revoked' };", ''),
  r('u30', 'an answer is not verified', "if (key === undefined || !verify(pub(key), expect, r.proof)) return { status: 0, code: 'bad_response_signature' };", ''),
  r('u32', 'an answer of another version is read', "if (r.status === 200 && !compatible(this.version, versionOf(r.contract) ?? '')) return { status: 426, code: 'incompatible_version' };", ''),
  r('u33', 'a retirement is not taken from the answer', "if (r.status === 403 && r.code === 'peer_retired' && r.body?.retirement) out.retirement = this.accept(r.body.retirement);", ''),
  r('u34', 'a request is served by the peer it names, not the one that answers', 'const target = this.world.peers[this.world.spoof[to] ?? to];', 'const target = this.world.peers[to];'),
  r('u35', 'a request goes over a cut link', '|| !this.world.linked(this.id, to)) return', '|| false) return'),
  r('u36', 'a replayed request is built anew', 'if (opt.replay && this.lastRequest[to]) req = clone(this.lastRequest[to]);', ''),
  r('u37', 'a wiped peer answers', "if (this.wiped) return { status: 0, code: 'unreachable' };\n    const [pathOnly", "const [pathOnly"),
  r('u38', 'a catalogue of a lower version is taken', "if (version < this.catalogue.version) return { status: 409, code: 'catalogue_rollback' };", ''),
  r('u39', 'the same catalogue version is refused', 'if (version < this.catalogue.version) return', 'if (version <= this.catalogue.version) return'),
  r('u40', 'a catalogue revokes nothing', 'for (const r of revoke) this.catalogue.revoked.add(r);', ''),
  r('u41', 'a catalogue forgets nothing', 'for (const r of remove) delete this.catalogue.keys[r];', ''),
  // pulling
  r('p1', 'a reader with no cursor reads events from the start', 'if (!this.cursors[from]) {\n        const s = this.takeSnapshot', 'if (false) {\n        const s = this.takeSnapshot'),
  r('p2', 'an expired cursor is not dropped', 'if (r.status === 410) { codes.push(r.code); delete this.cursors[from]; continue; }', 'if (r.status === 410) { codes.push(r.code); continue; }'),
  r('p3', 'an expired cursor is not counted', 'codes.push(r.code); delete', 'delete'),
  r('p4', 'a failed read is a success', "if (r.status !== 200) return { status: r.status, code: r.code, applied: applied + (r.retirement === 'applied' ? 1 : 0), pages, snapshots, outcomes, codes };", ''),
  r('p5', 'a read that ends is not a convergence', 'if (!r.body.has_more) { this.lastConverged = this.world.now;', 'if (!r.body.has_more) {'),
  r('p6', 'a read that stops short is a convergence', 'if (opt.max_pages && pages >= opt.max_pages) return', 'if (opt.max_pages && pages >= opt.max_pages) { this.lastConverged = this.world.now; return'),
  r('p7', 'a read does not keep its cursor', 'this.cursors[from] = r.body.next_cursor;', ''),
  r('p8', 'a read counts a page twice', 'pages += 1;\n      for (const ev', 'pages += 2;\n      for (const ev'),
  r('p9', 'a snapshot is read once', 'if (!r.body.has_more) break;\n      token = r.body.next;', 'break;'),
  r('p10', 'a snapshot does not raise the count of the origins', 'for (const [o, n] of Object.entries(vector)) this.floor[o] = Math.max(this.floor[o] ?? 0, n);', ''),
  r('p11', 'a snapshot lowers the count of the origins', 'this.floor[o] = Math.max(this.floor[o] ?? 0, n);', 'this.floor[o] = n;'),
  r('p12', 'a snapshot leaves the cursor where it was', 'this.cursors[from] = resume;', ''),
  r('p13', 'a snapshot does not keep the counts it is sent', 'Object.assign(vector, r.body.vector);', ''),
  r('p14', 'a snapshot is not applied', 'for (const e of r.body.entries) note(this.accept(e));', ''),
  r('p15', 'a held event is not counted as applied', "if (o === 'applied' || o === 'held') applied += 1;", "if (o === 'applied') applied += 1;"),
  r('p16', 'a duplicate is counted as applied', "if (o === 'applied' || o === 'held') applied += 1;", "if (o === 'applied' || o === 'held' || o === 'duplicate') applied += 1;"),
  r('p17', 'a limit is not sent', "...(opt.limit ? { limit: opt.limit } : {}), ...extra });", '...extra });'),
  r('p20', 'a cut link is not cut', 'cut(a, b) { this.links.delete(linkKey(a, b)); }', 'cut(a, b) { }'),
  r('p21', 'the clock does not move', 'advance(s) { this.now += s; }', 'advance(s) { }'),
  // authorization
  r('z1', 'the age counts from nothing', 'return this.activePeers().length ? this.world.now - this.lastConverged : 0;', 'return this.world.now - this.lastConverged;'),
  r('z2', 'a peer with no peers is isolated', 'return this.activePeers().length ? this.world.now - this.lastConverged : 0;', 'return this.world.now - this.lastConverged || 0;'),
  r('z3', 'the age is counted from the start', 'this.world.now - this.lastConverged : 0', 'this.world.now : 0'),
  r('z4', 'the peers counted include the revoked', '!this.catalogue.revoked.has(i) && this.registryState(i)', 'this.registryState(i)'),
  r('z5', 'the peers counted include the retired', "&& this.registryState(i) !== 'retired' &&", '&&'),
  r('z6', 'the peers counted include strangers', '&& this.world.peers[i]?.deployment_id === this.deployment_id);', ');'),
  r('z7', 'a peer is isolated at the bound', 'return this.authzAge() > STALE_AUTHZ_S;', 'return this.authzAge() >= STALE_AUTHZ_S;'),
  r('z8', 'a peer is isolated only far past the bound', 'return this.authzAge() > STALE_AUTHZ_S;', 'return this.authzAge() > STALE_AUTHZ_S * 2;'),
  r('k12', 'seed is not a secret name', "['secret', 'password', 'passphrase', 'passwd', 'seed']", "['secret', 'password', 'passphrase', 'passwd']"),
  r('k13', 'any name that contains token is secret', "if (s[s.length - 1] === 'token') return true;", "if (s.includes('token')) return true;"),
  r('k14', 'an api key is not a secret name', "['private', 'api', 'signing', 'access', 'auth', 'session'].includes(s[i - 1])", "['private', 'signing', 'access', 'auth', 'session'].includes(s[i - 1])"),
  r('k20', 'a private field is secret', "['secret', 'password', 'passphrase', 'passwd', 'seed']", "['secret', 'password', 'passphrase', 'passwd', 'seed', 'private']"),
  r('k21', 'key material is not a secret name', "|| (x === 'key' && s[i + 1] === 'material'));", ");"),
  r('k22', 'a name is not split at a change of case', ".replace(/([a-z0-9])([A-Z])/g, '$1_$2')", ''),
  r('k24', 'a name is judged by substring', 'export const isSecretName = (name) => {\n  const s = nameSegments(name);', 'export const isSecretName = (name) => {\n  if (/secret|private|token|seed/i.test(name)) return true;\n  const s = nameSegments(name);'),
  r('a13', 'a secret is looked for only at the top level', 'Object.entries(v).some(([k, c]) => isSecretName(k) || hasSecret(c))', 'Object.entries(v).some(([k, c]) => isSecretName(k))'),
  r('z9', 'a user with no record is authorized', 'return this.value(\'user\', user) !== undefined && this.activeRevocations', 'return this.activeRevocations'),
  r('z10', 'a revocation is not read', "this.activeRevocations('user', user).length === 0;", 'true;'),
  r('z11', 'a write to the user record lifts a revocation', "&& this.activeRevocations('user', user).length === 0;", "&& this.activeRevocations('user', user).filter((r) => cmpStamp(r.event, this.entry('user', user).event) > 0).length === 0;"),
  r('z12', 'a revocation of a credential takes a user\'s authority away', "v.event.data?.target_kind === targetKind && v.event.data?.target_id === targetId", "v.event.data?.target_id === targetId"),
  r('z13', 'a revocation of another user takes this one\'s authority away', "v.event.data?.target_kind === targetKind && v.event.data?.target_id === targetId", "v.event.data?.target_kind === targetKind"),
  r('z40', 'a lift of a credential revocation is applied', "&& !(targetKind === 'user' && lifted.has(v.event.entity_id)));", "&& !lifted.has(v.event.entity_id));"),
  r('z41', 'a lift of a credential revocation is made', "if (kind === 'lift') { const rv = this.entry('revocation', data?.revocation_id); if (rv && !rv.deleted && rv.event.data?.target_kind !== 'user') return { status: 400, code: 'bad_event' }; }", ''),
  r('z42', 'a lift of a revocation that is deleted or unknown is refused', "if (rv && !rv.deleted && rv.event.data?.target_kind !== 'user')", "if (!rv || rv.event.data?.target_kind !== 'user')"),
  r('z23', 'one lift lifts every revocation', "targetKind === 'user' && lifted.has(v.event.entity_id)", "targetKind === 'user' && lifted.size"),
  r('z24', 'a lift lifts by its own id', "new Set(live.filter((v) => v.event.kind === 'lift').map((v) => v.event.data.revocation_id))", "new Set(live.filter((v) => v.event.kind === 'lift').map((v) => v.event.entity_id))"),
  r('z25', 'a lift is not read', "live.filter((v) => v.event.kind === 'lift')", "live.filter((v) => false)"),
  r('z26', 'a lift that names no revocation applies', "if (ev.kind === 'lift' && !(typeof ev.data?.revocation_id === 'string' && ev.data.revocation_id.length > 0)) return 'bad_event';", ''),
  r('z27', 'a lift that names an empty revocation applies', " && ev.data.revocation_id.length > 0)) return 'bad_event';", ')) return \'bad_event\';'),
  r('z28', 'a lift that names a number applies', "typeof ev.data?.revocation_id === 'string' &&", ''),
  r('z30', 'a lift may be tombstoned', "lift: { merge: 'grow_only', tombstone: false },", "lift: { merge: 'grow_only', tombstone: true },"),
  r('z31', 'a membership may be tombstoned', "membership: { merge: 'lww', tombstone: false },", "membership: { merge: 'lww', tombstone: true },"),
  r('z32', 'an assignment may be tombstoned', "assignment: { merge: 'lww', tombstone: false },", "assignment: { merge: 'lww', tombstone: true },"),
  r('z33', 'a setting may be tombstoned', "setting: { merge: 'lww', tombstone: false },", "setting: { merge: 'lww', tombstone: true },"),
  r('z34', 'a user cannot be deleted', "user: { merge: 'lww', tombstone: true },", "user: { merge: 'lww', tombstone: false },"),
  r('z35', 'a credential cannot be deleted', "credential: { merge: 'sticky', terminal: 'revoked', tombstone: true },", "credential: { merge: 'sticky', terminal: 'revoked', tombstone: false },"),
  r('z36', 'a put to a deleted entity is accepted at the origin', "if (op === 'put' && this.entry(kind, entity)?.deleted) return { status: 409, code: 'deleted' };", ''),
  r('z37', 'a tombstone is refused when the entity is deleted', "if (op === 'put' && this.entry(kind, entity)?.deleted)", "if (this.entry(kind, entity)?.deleted)"),
  r('z38', 'a deleted entity is refused with another code', "return { status: 409, code: 'deleted' };", "return { status: 400, code: 'deleted' };"),
  r('z39', 'a deleted entity is refused with another status', "return { status: 409, code: 'deleted' };", "return { status: 409, code: 'tombstone_not_allowed' };"),
  r('z14', 'a grant is allowed at an isolated peer', "if (GRANT_OPS.includes(op) && this.isolated()) return", "if (false) return"),
  r('z15', 'a sign-in is refused at an isolated peer', "if (GRANT_OPS.includes(op) && this.isolated()) return", "if (this.isolated()) return"),
  r('z16', 'the staleness of a grant is judged after the user', "    if (GRANT_OPS.includes(op) && this.isolated()) return { status: 403, code: 'authorization_stale', authz_age_s: this.authzAge() };\n    if (!this.userAuthorized(user)) return { status: 403, code: 'user_not_authorized' };", "    if (!this.userAuthorized(user)) return { status: 403, code: 'user_not_authorized' };\n    if (GRANT_OPS.includes(op) && this.isolated()) return { status: 403, code: 'authorization_stale', authz_age_s: this.authzAge() };"),
  r('z17', 'an unauthorized user is allowed', "if (!this.userAuthorized(user)) return { status: 403, code: 'user_not_authorized' };", ''),
  r('z18', 'a credential is honoured whatever its state', "if (!c || c.state === 'revoked' || revoked) return", "if (!c || revoked) return"),
  r('z19', 'a revoked credential is honoured when its revocation is a record', "if (!c || c.state === 'revoked' || revoked) return", "if (!c || c.state === 'revoked') return"),
  r('z20', 'a credential is checked against the revocations of users', "this.activeRevocations('credential', id).length > 0;", "this.activeRevocations('user', id).length > 0;"),
  r('z21', 'a credential is honoured at a peer that does not hold it', "if (!c || c.state === 'revoked' || revoked) return", "if (c && (c.state === 'revoked' || revoked)) return"),
  r('z22', 'a credential is refused at an isolated peer', "const c = this.value('credential', id);", "const c = this.isolated() ? undefined : this.value('credential', id);"),
  // retirement
  r('t1', 'a retirement needs no confirmation', "if (!confirmation) return { status: 400, code: 'confirmation_required' };", ''),
  r('t2', 'a peer already retired is retired again', "if (this.registryState(target) === 'retired') return { status: 409, code: 'peer_retired' };", ''),
  r('t3', 'a peer retiring itself names the sequence before its last', 'const final = self ? this.seq + 1 : this.have(target);', 'const final = self ? this.seq : this.have(target);'),
  r('t4', 'a peer retired by another names its own last sequence', 'const final = self ? this.seq + 1 : this.have(target);', 'const final = self ? this.seq + 1 : this.seq;'),
  r('t5', 'a peer retired by another names the highest sequence it has seen', 'const final = self ? this.seq + 1 : this.have(target);', 'const final = self ? this.seq + 1 : Math.max(...[...(this.seen[target] ?? [0])]);'),
  r('t6', 'a confirmation carries no time', 'confirmation: { by: confirmation.by, at: this.world.now, action: CONFIRMATION_ACTION }', 'confirmation: { by: confirmation.by, at: 0, action: CONFIRMATION_ACTION }'),
  r('t7', 'a confirmation names no administrator', 'confirmation: { by: confirmation.by, at', 'confirmation: { by: \'unknown\', at'),
  r('t8', 'a peer is retired by itself', 'if (target === this.id) return { status: 400, code: \'bad_ack\' };', ''),
  r('t9', 'a peer that is not retiring is retired', "if (!rec || rec.data.state !== 'retiring') return { status: 409, code: 'bad_request' };", ''),
  r('t10', 'a peer is retired before its events are held', "if (have < rec.data.final_seq) return { status: 409, code: 'not_converged', have, final_seq: rec.data.final_seq };", ''),
  r('t11', 'a peer is retired when it holds all but one', 'if (have < rec.data.final_seq) return', 'if (have < rec.data.final_seq - 1) return'),
  r('t12', 'a peer is retired when it holds exactly the final sequence only', 'if (have < rec.data.final_seq) return', 'if (have <= rec.data.final_seq) return'),
  r('t13', 'the retired record names the final sequence of nothing', "data: { state: 'retired', final_seq: rec.data.final_seq, confirmation: rec.data.confirmation, acked_by: this.id, acked_seq: have }", "data: { state: 'retired', final_seq: 0, confirmation: rec.data.confirmation, acked_by: this.id, acked_seq: have }"),
  r('t14', 'the retired record leaves out the confirmation', "final_seq: rec.data.final_seq, confirmation: rec.data.confirmation, acked_by", "final_seq: rec.data.final_seq, acked_by"),
  r('t15', 'a peer wipes without being retired', "if (!me || me.data.state !== 'retired') return { wiped: false, code: 'not_converged' };", ''),
  r('t16', 'a peer wipes when only retiring', "me.data.state !== 'retired') return", "me.data.state === 'active') return"),
  r('t17', 'a peer wipes with events nobody has', "if (this.seq > me.data.final_seq) return { wiped: false, code: 'unreplicated_events', own_seq: this.seq, final_seq: me.data.final_seq };", ''),
  r('t18', 'a peer wipes with one event nobody has', 'if (this.seq > me.data.final_seq) return', 'if (this.seq > me.data.final_seq + 1) return'),
  r('t19', 'a peer does not wipe with all events held', 'if (this.seq > me.data.final_seq) return', 'if (this.seq >= me.data.final_seq) return'),
  r('t20', 'a wipe leaves the log', '    this.log = [];\n    this.index = new Map();\n    this.seen = {};\n    this.floor = {};\n    this.cursors = {};\n    this.nonces = new Map();\n    this.ownAttempts = new Map();\n    this.catalogue', '    this.index = new Map();\n    this.seen = {};\n    this.floor = {};\n    this.cursors = {};\n    this.nonces = new Map();\n    this.ownAttempts = new Map();\n    this.catalogue'),
  r('t21', 'a wipe leaves the index', '    this.index = new Map();\n    this.seen = {};\n    this.floor = {};\n    this.cursors = {};\n    this.nonces = new Map();\n    this.ownAttempts', '    this.seen = {};\n    this.floor = {};\n    this.cursors = {};\n    this.nonces = new Map();\n    this.ownAttempts'),
  r('t22', 'a wipe leaves the count of the origins', '    this.seen = {};\n    this.floor = {};\n    this.cursors = {};\n    this.nonces', '    this.floor = {};\n    this.cursors = {};\n    this.nonces'),
  r('t23', 'a wipe leaves the floor', '    this.floor = {};\n    this.cursors = {};\n    this.nonces = new Map();\n    this.ownAttempts', '    this.cursors = {};\n    this.nonces = new Map();\n    this.ownAttempts'),
  r('t24', 'a wipe leaves the cursors', '    this.cursors = {};\n    this.nonces = new Map();\n    this.ownAttempts', '    this.nonces = new Map();\n    this.ownAttempts'),
  r('t25', 'a wipe leaves the nonces', '    this.nonces = new Map();\n    this.ownAttempts = new Map();\n    this.catalogue', '    this.ownAttempts = new Map();\n    this.catalogue'),
  r('t26', 'a wipe leaves the attempts', '    this.ownAttempts = new Map();\n    this.catalogue = { version: 0', '    this.catalogue = { version: 0'),
  r('t27', 'a wipe leaves the catalogue', "    this.catalogue = { version: 0, keys: {}, revoked: new Set() };\n    this.keyLabel", '    this.keyLabel'),
  r('t28', 'a wipe leaves the key', '    this.keyLabel = null;\n    this.wiped', '    this.wiped'),
  r('t29', 'a wipe leaves the peer serving', '    this.keyLabel = null;\n    this.wiped = true;\n    this.cache = null;', '    this.keyLabel = null;\n    this.cache = null;'),
  r('t30', 'a wipe leaves the state', '    this.wiped = true;\n    this.cache = null;\n    return { wiped: true };', '    this.wiped = true;\n    return { wiped: true };'),
  // attempts
  r('d1', 'an attempt record is made with the wrong writer', 'digestOf(spec.body ?? { text: \'hello\' }), peer_id: this.id,', 'digestOf(spec.body ?? { text: \'hello\' }), peer_id: \'peer-a\','),
  r('d2', 'an attempt record starts at revision zero', 'selection_rule: 1, rev: 1, ...(spec.extra ?? {}),', 'selection_rule: 1, rev: 0, ...(spec.extra ?? {}),'),
  r('d3', 'an attempt revision does not rise', 'rec.rev += 1;', ''),
  r('d5', 'an attempt record is looked up by any key', "k.startsWith(`attempt/${key}/`)", "k.startsWith('attempt/')"),
  r('d7', 'a peer with no record of an attempt may transmit', "if (!own) return out({ transmit: false, reason: recs.size ? 'remote_copy' : 'unknown_attempt' });", "if (!own) return out({ transmit: this.hasOrigin && unseen.includes(this.id), reason: recs.size ? 'remote_copy' : 'unknown_attempt' });"),
  r('d8', 'a pointer to a winner not seen makes the peer hold', "const winner = chooseTransmitter([own, ...others]);", "const winner = unseen.length ? { peer_id: unseen[0], state: 'accepted' } : chooseTransmitter([own, ...others]);"),
  r('d9', 'a pointer is read as the winner\'s record', "const unseen = [...new Set([...recs.values()].filter((r) => r.superseded_by && !recs.has(r.superseded_by)).map((r) => r.superseded_by))].sort();", "const unseen = [];"),
  r('d10', 'the winner is reported unseen when its record is held', '!recs.has(r.superseded_by)', 'true'),
  r('d11', 'a peer that holds a pointer cannot be told the pointers apart', 'if (ignorePointers) for (const [k, r] of recs) { const { superseded_by, ...rest } = r; void superseded_by; recs.set(k, rest); }', ''),
  r('d12', 'a peer with an origin that yields does not name the winner', "return out({ transmit: false, reason: winner.state === 'transmitted' ? 'transmitted_elsewhere' : 'not_selected', yield_to: winner.peer_id });", "return out({ transmit: false, reason: winner.state === 'transmitted' ? 'transmitted_elsewhere' : 'not_selected' });"),
  r('d13', 'a peer transmits without an origin', "if (!this.hasOrigin) return out({ transmit: false, reason: 'no_origin' });", ''),
  r('d14', 'a conflicting body is not seen', "if (others.some((r) => r.body_digest !== own.body_digest)) return out({ transmit: false, reason: 'conflicted' });", ''),
  r('d15', 'a record of another major version is read', "if (others.some((r) => !compatible(CPS_VERSION, String(r.contract).replace('mecon-cross-peer-sends/', '')))) return out({ transmit: false, reason: 'incompatible_peer' });", ''),
  r('d16', 'a state the peer does not know is read', "if (others.some((r) => !KNOWN_STATES.includes(r.state))) return out({ transmit: false, reason: 'unknown_remote_state' });", ''),
  r('d17', 'a peer that transmitted transmits again', "if (own.state === 'transmitted') return out({ transmit: false, reason: 'already_transmitted' });", ''),
  r('d18', 'a peer that yielded is not final', "if (own.state === 'superseded') return out({ transmit: false, reason: own.superseded_reason });", ''),
  r('d19', 'a yielding is not federated', "    } else if (d.yield_to) {\n      this.attemptSet(key, { state: 'superseded', superseded_by: d.yield_to, superseded_reason: d.reason });", "    } else if (d.yield_to) {\n      this.attemptSet(key, { state: 'superseded', superseded_reason: d.reason });"),
  r('d20', 'a transmission is not logged', "this.world.rf.push({ peer: this.id, key });", ''),
  r('d21', 'a transmission is not federated', "this.attemptSet(key, { state: 'transmitted', transmissions: 1 });", ''),
  // the validator
  v('v1', 'a step that asserts nothing is accepted', 'if (!ACTION_ONLY.has(st.do)) errors.push(', 'if (false) errors.push('),
  v('v2', 'an expectation that is not met is accepted', '} else if (!subset(st.expect, r)) errors.push(', '} else if (false) errors.push('),
  v('v3', 'a duplicate transmission is accepted', 'for (const [key, n] of counts) if (n > 1) errors.push(', 'for (const [key, n] of counts) if (n > 99) errors.push('),
  v('v4', 'a last step that asserts nothing is accepted', 'if (!c.steps[c.steps.length - 1].expect) errors.push(', 'if (false) errors.push('),
  v('v5', 'an unknown step is accepted', 'default: errors.push(`${at(i, st)}: unknown step`); return;', 'default: return;'),
  v('v6', 'a sync is not an action only', "'spoof', 'sync']", "'spoof', 'sync', 'emit']"),
  off('v7', 'an issue number is accepted', '/#\\d+/.test(text)'),
  off('v8', 'a private name is accepted', 'PRIVATE_NAMES.test(text)'),
  v('v9', 'a host name that is not reserved is accepted', '&& !HOST_OK.test(h)) fail(', '&& false) fail('),
  off('v10', 'a literal token is accepted', '/Bearer (?!<token>)[A-Za-z0-9._~-]{8,}/.test(text)'),
  v('v11', 'a profile the schema refuses is accepted', "{ fail('profile.json does not match profile.schema.json'); return { checked, failures, cases: 0 }; }", '{ }'),
  off('v12', 'a version that is not the reference\'s is accepted', 'profile.version !== CONTRACT_VERSION'),
  v('v13', 'changed parameters are accepted', "if (!same(profile.parameters, { stale_authz_s: STALE_AUTHZ_S, skew_s: SKEW_S, nonce_ttl_s: NONCE_TTL_S, page_default: PAGE_DEFAULT, page_max: PAGE_MAX })) fail(", 'if (false) fail('),
  off('v14', 'a changed kind list is accepted', "!same(profile.kinds.map((k) => k.kind), Object.keys(KINDS))"),
  off('v15', 'a changed merge rule is accepted', "!r || k.merge !== r.merge || k.tombstone !== r.tombstone || (k.terminal ?? null) !== (r.terminal ?? null)"),
  v('v16', 'a changed merge rule is accepted when it is the merge only', "if (!r || k.merge !== r.merge || k.tombstone", "if (!r || k.tombstone"),
  v('v17', 'a changed tombstone rule is accepted', "|| k.tombstone !== r.tombstone ||", '||'),
  v('v18', 'a changed terminal state is accepted', "|| (k.terminal ?? null) !== (r.terminal ?? null))", ')'),
  off('v19', 'a changed list of what is not federated is accepted', '!same(profile.not_federated.map((n) => n.item), NOT_FEDERATED)'),
  off('v20', 'a changed secret rule is accepted', 'profile.secret_field_rule !== SECRET_FIELD_RULE'),
  off('v21', 'changed refusals are accepted', '!same(profile.refusals, REFUSALS)'),
  off('v22', 'changed grant operations are accepted', '!same(profile.grant_operations, GRANT_OPS)'),
  off('v23', 'a changed confirmation action is accepted', 'profile.retirement.confirmation_action !== CONFIRMATION_ACTION'),
  v('v24', 'a sibling that is not a directory is accepted', 'if (!existsSync(v)) fail(', 'if (false) fail('),
  off('v25', 'a repeated rule id is accepted', 'ruleIds.has(r.id)'),
  v('v26', 'a decision citing a missing rule is accepted', 'for (const d of profile.decisions) for (const r of d.rules) if (!ruleIds.has(r)) fail(', 'for (const d of profile.decisions) for (const r of d.rules) if (false) fail('),
  off('v27', 'a golden event the schema refuses is accepted', '!eventValid(e)'),
  off('v28', 'a missing golden event is accepted', '!ex.events[kind]'),
  off('v29', 'golden data the schema refuses is accepted', '!entityValid[kind](data)'),
  off('v30', 'a golden event that does not carry the golden data is accepted', 'JSON.stringify(ex.events[kind]?.data) !== JSON.stringify(data)'),
  off('v31', 'golden data with a secret name is accepted', 'hasSecretName(data)'),
  off('v32', 'an attempt record the sends schema refuses is accepted', '!attemptValid(ex.events.attempt.data)'),
  off('v33', 'a new kind the schema refuses is accepted', '!eventValid(ex[name])'),
  off('v34', 'a golden events page the schema refuses is accepted', '!pageValid(ex.events_page)'),
  off('v35', 'a golden snapshot page the schema refuses is accepted', '!snapValid(ex.snapshot_page)'),
  off('v36', 'a golden request the schema refuses is accepted', '!authValid(ex.request_auth)'),
  off('v37', 'golden registry data the schema refuses is accepted', '!peerValid(doc)'),
  off('v38', 'an event the schema must refuse is accepted', 'eventValid(doc)'),
  v('v39', 'a page the schema must refuse is accepted', 'if (pageValid(doc)) fail(', 'if (false) fail('),
  v('v40', 'a request the schema must refuse is accepted', 'if (authValid(doc)) fail(', 'if (false) fail('),
  v('v41', 'registry data the schema must refuse is accepted', 'if (peerValid(doc)) fail(', 'if (false) fail('),
  v('v42', 'entity data the schema must refuse is accepted', 'if (entityValid[d.kind](d.data)) fail(', 'if (false) fail('),
  v('v43', 'the examples are not scanned', "  scan('fixtures/examples.json', JSON.stringify(ex), fail);\n", ''),
  v('v44', 'the profile is not scanned', "  scan('profile.json', JSON.stringify(profile), fail);\n", ''),
  v('v45', 'the README is not scanned', "  scan('README.md', readme, fail);\n", ''),
  v('v46', 'the case files are not scanned', '    scan(`cases/${f}`, JSON.stringify(doc), fail);\n', ''),
  v('v47', 'a README that omits a file is accepted', 'for (const f of allFiles) if (!readme.includes(`\\`${f}\\``)) fail(', 'for (const f of allFiles) if (false) fail('),
  v('v48', 'a README that omits a rule is accepted', 'for (const r of profile.rules) if (!readme.includes(`\\`${r.id}\\``)) fail(', 'for (const r of profile.rules) if (false) fail('),
  v('v49', 'a README that omits a decision is accepted', 'for (const d of profile.decisions) if (!readme.includes(`\\`${d.id}\\``)) fail(', 'for (const d of profile.decisions) if (false) fail('),
  v('v50', 'a README that omits a kind is accepted', 'for (const k of profile.kinds) if (!readme.includes(`\\`${k.kind}\\``)) fail(', 'for (const k of profile.kinds) if (false) fail('),
  v('v51', 'a README that omits what is not federated is accepted', 'for (const n of profile.not_federated) if (!readme.includes(`\\`${n.item}\\``)) fail(', 'for (const n of profile.not_federated) if (false) fail('),
  v('v52', 'a README that omits a refusal is accepted', 'for (const r of profile.refusals) if (!readme.includes(`\\`${r}\\``)) fail(', 'for (const r of profile.refusals) if (false) fail('),
  v('v53', 'a README with no open choices section is accepted', "if (!/## Open choices for the owner\\n\\n(None|\\|)/.test(readme)) fail(", 'if (false) fail('),
  v('v54', 'a README that omits a decision of the owner is accepted', 'if (!readme.includes(`"${d.answer}"`) || !readme.includes(d.question)) fail(', 'if (false) fail('),
  v('v70', 'an open choice is accepted', "if (profile.open_choices.length) fail(", 'if (false) fail('),
  v('v71', 'a decided record citing a missing rule is accepted', 'for (const r of d.rules) if (!ruleIds.has(r)) fail(`decided', 'for (const r of d.rules) if (false) fail(`decided'),
  v('v55', 'a case file that fails its schema is accepted', "if (!caseSchema(doc)) { fail(`cases/${f}: ${JSON.stringify(caseSchema.errors)}`); continue; }", ''),
  off('v56', 'a case file of another version is accepted', 'doc.contract !== `mecon-federation/${profile.version}`'),
  off('v57', 'a repeated case id is accepted', 'seen.has(c.id)'),
  v('v58', 'a case citing a rule that does not exist is accepted', 'for (const r of c.rules) { if (!ruleIds.has(r)) fail(', 'for (const r of c.rules) { if (false) fail('),
  v('v59', 'a case that crashes is accepted', 'replayed = [`${c.id}: the replay crashed: ${err.message}`];', 'replayed = [];'),
  v('v60', 'a mismatch of a replay is not reported', 'for (const m of replayed) fail(m);', ''),
  off('v61', 'a rule no case cites is accepted', '!cited.has(r)'),
  off('v62', 'a kind no case makes an event of is accepted', '!kindsUsed.has(k)'),
  off('v63', 'a refusal no case asserts is accepted', '!asserted.has(x)'),
  off('v64', 'a kind never offered to a peer is accepted', "!JSON.stringify(caseFiles.map((f) => readJson(`cases/${f}`))).includes(`\"${k}\"`)"),
  off('v65', 'fewer than 30 cases are accepted', 'caseCount < 30'),
  v('v66', 'an attempt made by a step is not counted as a kind', "if (s.do === 'attempt') kindsUsed.add('attempt');", ''),
  v('v67', 'a retirement made by a step is not counted as a kind', "if (s.do === 'retire') kindsUsed.add('peer');", ''),
  v('v68', 'an event made by hand is not counted as a kind', "if (s.event?.kind) kindsUsed.add(s.event.kind);", ''),
  v('v69', 'a refusal asserted in an expectation is not counted', 'for (const x of strings(s.expect ?? {})) if (refusalSet.has(x)) asserted.add(x);', ''),
];

// On a pull request (MUTATION_BASE set) only the mutants on changed lines run; otherwise every mutant does.
const SELECTED = selectChanged(MUTANTS, {
  fileOf: (m) => repoPath(m.file, ROOT),
  patternsOf: (m) => m.edits.map(([from]) => from),
  always: ['scripts/mutation-federation.mjs', 'federation-check.test.mjs'].map((p) => repoPath(p, ROOT)),
});
if (SELECTED.length === 0) { console.log('no mutants in the changed code; nothing to run'); process.exit(0); }

const WORKERS = Number(process.env.MUTATION_WORKERS ?? 4);

/** Runs the test file in a directory; returns the names of the tests that failed. */
const runTests = (cwd) => new Promise((done) => {
  const child = spawn('node', ['--test', '--test-reporter=spec', 'federation-check.test.mjs'], { cwd });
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
  const dir = mkdtempSync(join(tmpdir(), `mut-fed-${k}-`));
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
