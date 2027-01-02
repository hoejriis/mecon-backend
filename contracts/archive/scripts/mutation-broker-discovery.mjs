#!/usr/bin/env node
/**
 * Mutation check for the broker discovery and failover contract checks: the fake selector
 * (broker-discovery-reference.mjs) and the validator (validate-broker-discovery.mjs). A fake that no case catches
 * when broken proves nothing, so each rule of the fake and each check of the validator is broken once.
 * Run from contracts/:   node archive/scripts/mutation-broker-discovery.mjs
 *
 * It runs the unmutated tests first as a control and aborts if they fail. Each mutant then breaks one rule in the
 * source (the pattern must occur exactly once) and runs `node --test broker-discovery-check.test.mjs`. A mutant counts
 * as killed only when the run names at least one failing test; a crash, a syntax error or a timeout is
 * "inconclusive", never a kill. Each file is compared with its backup and restored in a `finally`. Any survivor,
 * inconclusive mutant or failing control makes the exit code non-zero.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoPath, selectChanged } from '../../scripts/lib/select-changed.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const R = 'archive/broker-discovery-reference.mjs';
const V = 'archive/validate-broker-discovery.mjs';

/** @type {Array<{id:string, description:string, file:string, edits:Array<[string,string]>}>} */
const MUTANTS = [
  // the advertisement filter
  { id: 'ad1', description: 'an advertisement is read with no LAN profile', file: R, edits: [["if (!lan) return { accepted: false, reason: 'no_lan_profile' };", "if (!lan) return { accepted: true };"]] },
  { id: 'ad2', description: 'another service type is read', file: R, edits: [["if (adv.service !== SERVICE) return { accepted: false, reason: 'wrong_service' };", ""]] },
  { id: 'ad3', description: 'another contract major is read', file: R, edits: [["if (adv.v !== undefined && adv.v !== SUPPORTED_MAJOR) return { accepted: false, reason: 'unsupported_version' };", ""]] },
  { id: 'ad3b', description: 'an advertisement with no version is ignored', file: R, edits: [["if (adv.v !== undefined && adv.v !== SUPPORTED_MAJOR)", "if (adv.v !== SUPPORTED_MAJOR)"]] },
  { id: 'ad5', description: 'a candidate of another Deployment is kept', file: R, edits: [["if (adv.site !== lan.site) return { accepted: false, reason: 'deployment_mismatch' };", ""]] },
  { id: 'ad6', description: 'a port of zero is kept', file: R, edits: [["|| adv.port < 1 ||", "||"]] },
  { id: 'ad6b', description: 'a port above 65535 is kept', file: R, edits: [["|| adv.port > 65535)", ")"]] },
  { id: 'ad7', description: 'an address that is not local is kept', file: R, edits: [["if (typeof adv.addr !== 'string' || !isLocalAddress(adv.addr)) return { accepted: false, reason: 'address_not_local' };", ""]] },
  { id: 'ad8', description: 'a goodbye is kept as a candidate', file: R, edits: [["if (adv.ttl === 0) return { goodbye: true };", ""]] },
  { id: 'ad9', description: 'the candidate limit is not enforced', file: R, edits: [["if (!this.candidates.has(key) && this.candidates.size >= this.p.max_candidates) {", "if (false) {"]] },
  { id: 'ad9b', description: 'the candidate limit is one too high', file: R, edits: [["this.candidates.size >= this.p.max_candidates", "this.candidates.size > this.p.max_candidates"]] },
  { id: 'ad10', description: 'a candidate never expires', file: R, edits: [["for (const [k, c] of this.candidates) if (c.expires <= this.now) this.candidates.delete(k);", ""]] },
  { id: 'ad10b', description: 'the expiry of a candidate closes its connection', file: R, edits: [["for (const [k, c] of this.candidates) if (c.expires <= this.now) this.candidates.delete(k);", "for (const [k, c] of this.candidates) if (c.expires <= this.now) { this.candidates.delete(k); if (this.active?.key === `lan:${k}`) this.lost('link'); }"]] },
  { id: 'ad11', description: '172.16 to 172.31 is not private', file: R, edits: [["(a === 172 && b >= 16 && b <= 31)", "(a === 172 && b >= 16)"]] },
  { id: 'ad11b', description: '10.0.0.0/8 is not private', file: R, edits: [["return a === 10 || (a === 172", "return (a === 172"]] },
  { id: 'ad11d', description: 'a link-local IPv6 address is not local', file: R, edits: [["return /^fe[89ab][0-9a-f]:/.test(v6) || /^f[cd][0-9a-f]{2}:/.test(v6);", "return /^f[cd][0-9a-f]{2}:/.test(v6);"]] },
  { id: 'ad11e', description: 'every address is local', file: R, edits: [["if ([a, b, c, d].some((n) => n > 255)) return false;", "if ([a, b, c, d].some((n) => n > 255)) return false;\n    return true;"]] },
  // the certificate check
  { id: 'ce2', description: 'a certificate from any authority is accepted', file: R, edits: [["if (!anchors.includes(cert.issuer)) return { ok: false, reason: 'untrusted_issuer' };", ""]] },
  { id: 'ce3', description: 'a certificate for any name is accepted', file: R, edits: [["if (!cert.names.includes(expectedName)) return { ok: false, reason: 'name_mismatch' };", ""]] },
  { id: 'ce4', description: 'validity is never checked', file: R, edits: [["if (timeTrusted && (now < cert.not_before || now > cert.not_after)) return", "if (false) return"]] },
  { id: 'ce4b', description: 'a certificate not yet valid is accepted', file: R, edits: [["(now < cert.not_before || now > cert.not_after)", "(now > cert.not_after)"]] },
  { id: 'ce4c', description: 'validity is checked without trusted time', file: R, edits: [["if (timeTrusted && (now <", "if ((now <"]] },
  { id: 'ce5', description: 'a missing certificate is accepted', file: R, edits: [["if (!cert) return { ok: false, reason: 'no_certificate' };", ""]] },
  { id: 'ce6', description: 'the advertised host name is verified instead of the provisioned one', file: R, edits: [["nameFor(t) { return t.kind === 'lan' ? this.lan.name :", "nameFor(t) { return t.kind === 'lan' ? t.c.host :"]] },
  { id: 'ce7', description: 'certificate verification is skipped', file: R, edits: [["    if (!v.ok) { this.rejected[t.key] = v.reason; return { ok: false, kind: 'tls', reason: v.reason }; }\n", ""]] },
  { id: 'ce8', description: 'the Internet brokers are verified against the LAN anchors', file: R, edits: [["anchorsFor(t) { return t.kind === 'lan' ? this.lan.anchors : this.world.internet[t.broker].anchors; }", "anchorsFor(t) { return this.lan ? this.lan.anchors : this.world.internet[t.broker].anchors; }"]] },
  { id: 'ce9', description: 'a refusal is not cooled down for the long time', file: R, edits: [["const tls = kind === 'tls';", "const tls = false;"]] },
  { id: 'ce10', description: 'a refusal is not recorded', file: R, edits: [["this.rejected[t.key] = v.reason; return", "return"]] },
  { id: 'ce11', description: 'a refusal is still shown after the certificate is right', file: R, edits: [["    delete this.rejected[t.key];\n", ""]] },
  // order and choice
  { id: 'or1', description: 'the LAN candidates come after the Internet brokers', file: R, edits: [["return [...lan, ...net];", "return [...net, ...lan];"]] },
  { id: 'or2', description: 'the secondary comes before the primary', file: R, edits: [["return [...lan, ...net];", "return [...lan, ...net.reverse()];"]] },
  { id: 'or4', description: 'a device keeps its first broker session when it uses the other', file: 'broker-reference.mjs', edits: [["if (this.on && this.on !== brokerName) this.disconnect(true);", ""]] },
  // delays and switching
  { id: 'sw1', description: 'a delay does not double', file: R, edits: [["base * 2 ** Math.max(0, fails - 1)", "base * Math.max(1, fails)"]] },
  { id: 'sw2', description: 'a delay has no cap', file: R, edits: [["return Math.min(cap, base * 2 ** Math.max(0, fails - 1));", "return base * 2 ** Math.max(0, fails - 1);"]] },
  { id: 'sw3', description: 'failback has no hold-down', file: R, edits: [["      if (this.now - this.active.since < this.holdFor(t)) continue;\n", ""]] },
  { id: 'sw3b', description: 'the hold-down is one second short', file: R, edits: [["if (this.now - this.active.since < this.holdFor(t)) continue;", "if (this.now - this.active.since < this.holdFor(t) - 1) continue;"]] },
  { id: 'sw4', description: 'the hold-down does not grow with unstable connections', file: R, edits: [["this.p.hold_down_s * 2 ** (this.unstable[t.key] ?? 0))", "this.p.hold_down_s)"]] },
  { id: 'sw4b', description: 'the hold-down growth has no cap', file: R, edits: [["return Math.min(this.p.failback_max_s, this.p.hold_down_s", "return Math.min(Infinity, this.p.hold_down_s"]] },
  { id: 'sw5', description: 'a short connection is not counted unstable', file: R, edits: [["this.unstable[a.key] = (this.unstable[a.key] ?? 0) + 1; ", ""]] },
  { id: 'sw5b', description: 'a short connection is not counted as a failure', file: R, edits: [["else { this.fails[a.key] = (this.fails[a.key] ?? 0) + 1; this.unstable", "else { this.unstable"]] },
  { id: 'sw6', description: 'a stable connection does not reset the counts', file: R, edits: [["{ this.fails[this.active.key] = 0; this.unstable[this.active.key] = 0; }", "{}"]] },
  { id: 'sw6b', description: 'the stability time is one second too long', file: R, edits: [["this.now - this.active.since === this.p.stable_after_s)", "this.now - this.active.since === this.p.stable_after_s + 1)"]] },
  { id: 'sw7', description: 'a lost broker is retried first instead of cooled down', file: R, edits: [["this.cool[a.key] = this.now + this.p.backoff_base_s; // stable", "this.cool[a.key] = this.now; // stable"]] },
  { id: 'sw8', description: 'a broker restart does not fail over at once', file: R, edits: [["    this.connectNext(); // the lost broker is cooling down, so the next in order is tried at once\n", ""]] },
  { id: 'sw9', description: 'a restart of a broker the client is not on is a loss', file: R, edits: [["if (this.active?.broker !== name) return;", "if (!this.active) return;"]] },
  { id: 'sw10', description: 'a failback does not probe first', file: R, edits: [["      const r = this.check(t);\n      if (!r.ok) { this.failed(t, r); return; }\n      const o = this.open(t, 'failback');", "      const o = this.open(t, 'failback');"]] },
  { id: 'sw11', description: 'a failed probe is not counted against the better broker', file: R, edits: [["if (!r.ok) { this.failed(t, r); return; }", "if (!r.ok) { return; }"]] },
  { id: 'sw12', description: 'a better broker in its cool-down is probed', file: R, edits: [["      if ((this.cool[t.key] ?? 0) > this.now) continue;\n      if (this.now - this.active.since", "      if (this.now - this.active.since"]] },
  { id: 'sw13', description: 'a failed first attempt does not move to the next broker', file: R, edits: [["      this.failed(t, r);\n    }\n  }\n\n  holdFor", "      this.failed(t, r);\n      return;\n    }\n  }\n\n  holdFor"]] },
  { id: 'sw14', description: 'the active broker is probed as a better one', file: R, edits: [["order.slice(0, Math.max(here, 0))", "order.slice(0, Math.max(here, 0) + 1)"]] },
  { id: 'sw15', description: 'a client not connected keeps no cool-down after a failed attempt', file: R, edits: [["    this.cool[t.key] = this.now + this.delay(r.kind, this.fails[t.key]);\n  }", "  }"]] },
  { id: 'sw16', description: 'the hold-down value is 59 s', file: R, edits: [["  hold_down_s: 60,", "  hold_down_s: 59,"]] },
  // safety
  { id: 'sf1', description: 'an unacknowledged publish is not counted uncertain', file: R, edits: [["    this.uncertain += this.inflight.length;\n", ""]] },
  { id: 'sf2', description: 'an unacknowledged publish is published again after the switch', file: R, edits: [["    this.dropInflight();\n    const heldFor", "    const heldFor"], ["    this.dropInflight();\n    this.active = {", "    for (const f of this.inflight) { this.dev.emit(f.stream, { seq: f.seq }); this.republished++; }\n    this.inflight = [];\n    this.active = {"]] },
  { id: 'sf3', description: 'a switch starts a new epoch', file: R, edits: [["    this.log.push({ at: this.now, kind, to: t.key });", "    this.log.push({ at: this.now, kind, to: t.key });\n    this.dev.epoch += 1;"]] },
  { id: 'sf4', description: 'a switch resets the sequence numbers', file: R, edits: [["    this.log.push({ at: this.now, kind, to: t.key });", "    this.log.push({ at: this.now, kind, to: t.key });\n    this.dev.seq = {};"]] },
  { id: 'sf6', description: 'a switch transmits on the radio', file: R, edits: [["    this.log.push({ at: this.now, kind, to: t.key });", "    this.log.push({ at: this.now, kind, to: t.key });\n    this.rfTx += kind === 'failback' ? 1 : 0;"]] },
  // trust management
  { id: 'ad11c', description: '169.254.0.0/16 is accepted as local', file: R, edits: [["return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);", "return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);"]] },
  { id: 'ad11f', description: '100.64.0.0/10 is accepted as local', file: R, edits: [["return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);", "return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);"]] },
  { id: 'or6', description: 'the client does not stay on the LAN candidate it uses', file: R, edits: [["    if (cur > 0) lan.unshift(...lan.splice(cur, 1));\n", ""]] },
  { id: 'sw17', description: 'break before make does not return to the broker it left', file: R, edits: [["if (!r.ok) { this.failed(t, r); this.connectNext(); return; }", "if (!r.ok) { this.failed(t, r); return; }"]] },
  { id: 'sw19', description: 'a stable session is not retried in place', file: R, edits: [["if (this.retryInPlace && cause === 'restart') this.hold", "if (false) this.hold"]] },
  { id: 'sw20', description: 'the retry in place is not waited for', file: R, edits: [["if (this.now < this.hold.until) return; // retry the same broker in place first", ""]] },
  { id: 'tm6', description: 'an update with a bad signature is applied', file: R, edits: [["if (signature !== 'valid') return { accepted: false, reason: 'bad_signature' };", ""]] },
  { id: 'tm7', description: 'a replayed update is applied', file: R, edits: [["if (n <= this.counter) return { accepted: false, reason: 'replayed_update' };", ""]] },
  { id: 'tm7b', description: 'the counter of an applied update is not recorded', file: R, edits: [["    this.counter = n;\n", ""]] },
  { id: 'tm7c', description: 'a refused update consumes its counter', file: R, edits: [["    const inUse = this.active.kind", "    this.counter = n;\n    const inUse = this.active.kind"]] },
  { id: 'tm8', description: 'the profile in use can be changed', file: R, edits: [["if (inUse && (remove.includes(inUse) || replace?.old === inUse)) return { accepted: false, reason: 'profile_in_use' };", ""]] },
  { id: 'tm8b', description: 'the profile in use can be replaced', file: R, edits: [["|| replace?.old === inUse))", "))"]] },
  { id: 'tm9', description: 'replacing an anchor not held is accepted', file: R, edits: [["if (!this.lan.anchors.includes(replace.old)) return { accepted: false, reason: 'unknown_anchor' };", ""]] },
  { id: 'tm10', description: 'a replace adds before it removes', file: R, edits: [["next = [...new Set(this.lan.anchors.map((a) => (a === replace.old ? replace.new : a)))];", "next = [...new Set([...this.lan.anchors, replace.new])]; if (next.length > this.p.max_anchors) return { accepted: false, reason: 'trust_set_full' }; next = next.filter((a) => a !== replace.old);"]] },
  { id: 'tm11', description: 'the in-use anchor is not tracked', file: R, edits: [["anchor: t.kind === 'lan' ? this.world.certs[ep.cert].issuer : null", "anchor: null"]] },
  { id: 'tm1', description: 'an anchor changes with no broker connection', file: R, edits: [["if (!this.active) return { accepted: false, reason: 'no_management_path' };", ""]] },
  { id: 'tm2', description: 'a third anchor is accepted', file: R, edits: [["if (next.length > this.p.max_anchors) return { accepted: false, reason: 'trust_set_full' };", ""]] },
  { id: 'tm3', description: 'the last anchor is removable', file: R, edits: [["if (next.length === 0) return { accepted: false, reason: 'last_anchor' };", ""]] },
  { id: 'tm4', description: 'an anchor changes with no LAN profile', file: R, edits: [["if (!this.lan) return { accepted: false, reason: 'no_lan_profile' };", ""]] },
  { id: 'tm5', description: 'a removed anchor stays', file: R, edits: [[".filter((a) => !remove.includes(a));", ";"]] },
  // the validator
  { id: 'vd1', description: 'a step that asserts nothing is accepted', file: V, edits: [["if (!ACTION_ONLY.has(s.do)) errors.push(`${at}: a step that asserts nothing`);", ""]] },
  { id: 'vd2', description: 'a case that ends on no assertion is accepted', file: V, edits: [["if (!last.expect) errors.push(", "if (false) errors.push("]] },
  { id: 'vd3', description: 'an uncited rule is accepted', file: V, edits: [["for (const r of ruleIds) if (!cited.has(r) && !unverified.has(r)) fail(", "for (const r of ruleIds) if (false) fail("]] },
  { id: 'vd4', description: 'a case citing a rule that does not exist is accepted', file: V, edits: [["if (!ruleIds.has(r)) fail(", "if (false) fail("]] },
  { id: 'vd5', description: 'a case citing a rule marked to verify is accepted', file: V, edits: [["if (unverified.has(r)) fail(", "if (false) fail("]] },
  { id: 'vd6', description: 'an unasserted ignore reason is accepted', file: V, edits: [["if (!asserted.ignored.has(r)) fail(", "if (false) fail("]] },
  { id: 'vd7', description: 'an unasserted certificate refusal is accepted', file: V, edits: [["!asserted.rejected.has(r)) fail(", "false) fail("]] },
  { id: 'vd8', description: 'an unasserted management refusal is accepted', file: V, edits: [["if (!asserted.management.has(r)) fail(", "if (false) fail("]] },
  { id: 'vd9', description: 'an unasserted switch kind is accepted', file: V, edits: [["if (!asserted.kinds.has(k)) fail(", "if (false) fail("]] },
  { id: 'vd10', description: 'a refusal with no control is accepted', file: V, edits: [["if (!c.steps.slice(at + 1).some((s) => s.expect?.active === k)) fail(", "if (false) fail("]] },
  { id: 'vd11', description: 'a refusal that does not assert no credential left is accepted', file: V, edits: [["&& !('credentials_leaked' in s.expect)) fail(", "&& false) fail("]] },
  { id: 'vd12', description: 'parameters that differ from the reference are accepted', file: V, edits: [["if (JSON.stringify(profile.switching.parameters) !== JSON.stringify(PARAMS)) fail(", "if (false) fail("]] },
  { id: 'vd13', description: 'an accepted candidate with no endpoint is accepted', file: V, edits: [["&& !world.endpoints[s.advert.addr]) fail(", "&& false) fail("]] },
  { id: 'vd14', description: 'a firmware dependency the README omits is accepted', file: V, edits: [["if (!readme.includes(d.id)) fail(", "if (false) fail("]] },
  { id: 'vd15', description: 'a host name is accepted', file: V, edits: [["if (/\\b[a-z0-9-]+(\\.[a-z0-9-]+)*\\.(com|cloud|dk|net|org|io|lan|invalid|test)\\b/i.test(text)) fail(", "if (false) fail("]] },
  { id: 'vd16', description: 'an issue-style number is accepted', file: V, edits: [["if (/#\\d+/.test(text)) fail(", "if (false) fail("]] },
  { id: 'vd17', description: 'a certificate with an unknown issuer is accepted', file: V, edits: [["if (cert.issuer !== 'self' && !world.cas.includes(cert.issuer)) fail(", "if (false) fail("]] },
  { id: 'vd18', description: 'a broker version the contract does not build on is accepted', file: V, edits: [["if (!profile.builds_on.broker.startsWith(", "if (false && !profile.builds_on.broker.startsWith("]] },
  { id: 'vd19', description: 'a refusal of an Internet broker needs no control', file: V, edits: [["const ep = world.endpoints[k.split(':')[1]] ?? world.internet[k];", "const ep = world.endpoints[k.split(':')[1]];"]] },
  { id: 'vd20', description: 'an unknown step is accepted', file: V, edits: [["default: errors.push(`${at}: unknown step`); return;", "default: return;"]] },
];

// On a pull request (MUTATION_BASE set) only the mutants on changed lines run; otherwise every mutant does.
const SELECTED = selectChanged(MUTANTS, {
  fileOf: (m) => repoPath(m.file, ROOT),
  patternsOf: (m) => m.edits.map(([from]) => from),
  always: ['archive/scripts/mutation-broker-discovery.mjs', 'archive/broker-discovery-check.test.mjs'].map((p) => repoPath(p, ROOT)),
});
if (SELECTED.length === 0) { console.log('no mutants in the changed code; nothing to run'); process.exit(0); }

const runTests = () => {
  const r = spawnSync('node', ['--test', '--test-reporter=spec', 'archive/broker-discovery-check.test.mjs'], { cwd: ROOT, encoding: 'utf8', timeout: 180000 });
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
