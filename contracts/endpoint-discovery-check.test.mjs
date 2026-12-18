// Tests of the endpoint discovery and failover contract checks: that the shipped contract passes, that the helpers
// behave (the catalogue check, the route check, the signature stand-in), and that the validator refuses what it must
// (a vacuous case, an unexercised rule or reason, a refusal with no control, an unreserved host name or address, a
// document the schemas must refuse). The mutation script (scripts/mutation-endpoint-discovery.mjs) breaks the
// reference and the checks one rule at a time and requires a test here to fail for each.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { validateEndpointDiscovery, replayCase, checkWire } from './validate-endpoint-discovery.mjs';
import { jcsOf, publicKeyOf, signText, verifyText, seedOf, spkiOf, pinOfSpki } from './endpoint-discovery-wire.mjs';
import { checkCatalogue, routeAllowed, sign, verifySig, pinOf, deploymentIdOf, signCatalogue, digestOf, sha, pub, DEFINITE_REFUSALS, INVITATION, parseInvitation, typedUrl, scanQr, qrPayload, hostOf, isPrivateEntry, WEB_KINDS, FakeWorld, FakeClient, PARAMS } from './endpoint-discovery-reference.mjs';

const quiet = (fn) => {
  const e = console.error;
  const l = console.log;
  console.error = () => {};
  console.log = () => {};
  try { return fn(); } finally { console.error = e; console.log = l; }
};
/** Runs the validator on an edited copy of the contract directory; returns its failure count and its messages. */
const withCopy = (edit) => {
  const dir = mkdtempSync(join(tmpdir(), 'ed-'));
  const messages = [];
  const e = console.error;
  try {
    cpSync('endpoint-discovery/v1', dir, { recursive: true });
    edit((p) => JSON.parse(readFileSync(join(dir, p), 'utf8')), (p, v) => writeFileSync(join(dir, p), `${JSON.stringify(v)}\n`), dir);
    console.error = (...a) => messages.push(a.join(' '));
    const l = console.log;
    console.log = () => {};
    let r;
    try { r = validateEndpointDiscovery(dir); } finally { console.log = l; }
    return { failures: r.failures, messages: messages.join('\n') };
  } finally { console.error = e; rmSync(dir, { recursive: true, force: true }); }
};
const refuses = (edit, re, why) => { const r = withCopy(edit); assert.ok(r.failures > 0 && re.test(r.messages), `${why}: ${r.messages}`); };
const findCase = (f, id) => f.cases.find((c) => c.id === id);
const world = JSON.parse(readFileSync('endpoint-discovery/v1/fixtures/world.json', 'utf8'));
const DEP = deploymentIdOf(pub('key-d1-root'));
const cat = (name) => signCatalogue(world.catalogues[name]);
const enrolCtx = { pinned: null, invitation: { deployment_id: DEP }, now: 100 };
const pinned = { deployment_id: DEP, root_key: pub('key-d1-root'), version: 2 };

test('the endpoint discovery contract validates, with 112 cases', () => {
  const r = quiet(() => validateEndpointDiscovery());
  assert.equal(r.failures, 0);
  assert.equal(r.cases, 112);
});

test('the signature stand-in binds the key and every field, and the Deployment id is the hash of the genesis key', () => {
  const s = sign('k1', { a: 1, b: [2] });
  assert.equal(verifySig(pub('k1'), { b: [2], a: 1 }, s), true);
  assert.equal(verifySig(pub('k2'), { a: 1, b: [2] }, s), false);
  assert.equal(verifySig(pub('k1'), { a: 2, b: [2] }, s), false);
  assert.equal(verifySig(pub('k1'), { a: 1, b: [2] }, undefined), false);
  assert.match(pub('k1'), /^[A-Za-z0-9_-]{43}$/, 'a public key is 32 bytes as base64url without padding');
  assert.match(DEP, /^dep_[0-9a-f]{32}$/, 'a Deployment id is 128 bits');
  assert.notEqual(deploymentIdOf(pub('key-d1-root')), deploymentIdOf(pub('key-d2-root')));
  // The id is the SHA-256 of the raw key bytes (the base64url text decoded), not of the text.
  const raw = Buffer.alloc(32, 1);
  assert.equal(deploymentIdOf(raw.toString('base64url')), 'dep_72cd6e8422c407fb6d098690f1130b7d');
  assert.notEqual(deploymentIdOf(raw.toString('base64url')), `dep_${sha(raw.toString('base64url')).slice(0, 32)}`);
  assert.match(s, /^[A-Za-z0-9_-]{86}$/, 'a signature is 64 bytes as base64url without padding');
  assert.equal(Buffer.from(s, 'base64url').length, 64);
  assert.equal(verifySig(pub('k1'), { a: 1, b: [2] }, `${s.slice(0, 85)}`), false, 'a short signature is refused');
  assert.equal(verifySig(pub('k1'), { a: 1, b: [2] }, `sig:${'0'.repeat(32)}`), false, 'the old text is refused');
  assert.match(pinOf('x'), /^[A-Za-z0-9_-]{43}$/);
  assert.equal(sha('abc').length, 64);
  assert.equal(digestOf({ b: 1, a: 2, signature: 'x' }), digestOf({ a: 2, b: 1 }), 'the digest is of the canonical form without the signature');
  assert.equal(hostOf('https://192.168.1.20:8443'), '192.168.1.20');
  assert.equal(hostOf('https://local.example.org'), 'local.example.org');
});

test('the catalogue check: what enrolment accepts and each reason it refuses', () => {
  assert.deepEqual(checkCatalogue(cat('cat-v1'), enrolCtx), { ok: true });
  const why = (name, ctx = enrolCtx) => checkCatalogue(cat(name), ctx).reason;
  assert.equal(why('cat-v1-tampered'), 'bad_signature');
  assert.equal(why('cat-foreign'), 'deployment_mismatch');
  assert.equal(why('cat-forged-id'), 'genesis_mismatch');
  assert.equal(why('cat-http'), 'insecure_origin');
  assert.equal(why('cat-path'), 'origin_has_path');
  assert.equal(why('cat-duplicate'), 'duplicate_endpoint');
  assert.equal(why('cat-too-long'), 'validity_too_long');
  assert.equal(why('cat-nine'), 'too_many_endpoints');
  assert.equal(why('cat-kind'), 'unknown_kind');
  assert.equal(why('cat-bad-chain'), 'bad_chain');
  assert.deepEqual(checkCatalogue(cat('cat-rot-new'), enrolCtx), { ok: true });
  const eight = signCatalogue({ ...world.catalogues['cat-nine'], body: { ...world.catalogues['cat-nine'].body, endpoints: world.catalogues['cat-nine'].body.endpoints.slice(0, 8) } });
  assert.deepEqual(checkCatalogue(eight, enrolCtx), { ok: true }, 'eight endpoints are allowed');
  const edge = signCatalogue({ ...world.catalogues['cat-v1'], body: { ...world.catalogues['cat-v1'].body, expires_at: PARAMS.catalogue_max_validity_s } });
  assert.deepEqual(checkCatalogue(edge, enrolCtx), { ok: true }, 'thirty days exactly is allowed');
  assert.equal(checkCatalogue(null, enrolCtx).reason, 'malformed');
  assert.equal(checkCatalogue({ endpoints: 'x' }, enrolCtx).reason, 'malformed');
});

test('the catalogue check: an enrolled client, rollback, rotation by chain, expiry to the second', () => {
  const ctx = (extra = {}) => ({ pinned, now: 100, ...extra });
  assert.deepEqual(checkCatalogue(cat('cat-v2'), ctx()), { ok: true });
  assert.deepEqual(checkCatalogue(cat('cat-v2'), ctx({ pinned: { ...pinned, version: 2 } })), { ok: true }, 'the same version is accepted');
  assert.equal(checkCatalogue(cat('cat-v1'), ctx()).reason, 'rollback');
  assert.equal(checkCatalogue(cat('cat-foreign'), ctx()).reason, 'deployment_mismatch');
  assert.equal(checkCatalogue(cat('cat-v1-tampered'), ctx({ pinned: { ...pinned, version: 1 } })).reason, 'bad_signature');
  assert.deepEqual(checkCatalogue(cat('cat-rot-new'), ctx()), { ok: true });
  assert.equal(checkCatalogue(cat('cat-rot-unannounced'), ctx()).reason, 'unknown_root');
  assert.equal(checkCatalogue(cat('cat-v4-old-root'), ctx({ pinned: { ...pinned, root_key: pub('key-d1-n1') } })).reason, 'unknown_root');
  const broken = { ...cat('cat-rot-new'), root_chain: [{ from: pub('key-d1-root'), to: pub('key-d1-n1'), signature: 'A'.repeat(86) }] };
  assert.equal(checkCatalogue(broken, ctx()).reason, 'bad_chain');
  const skipped = signCatalogue({ ...world.catalogues['cat-rot-new'], chain: [['key-d1-root', 'key-d1-other']] });
  assert.equal(checkCatalogue(skipped, ctx()).reason, 'bad_chain', 'a chain that does not end at the signing key');
  const doc = cat('cat-v2');
  assert.equal(checkCatalogue(doc, ctx({ now: doc.expires_at - 1 })).ok, true);
  assert.equal(checkCatalogue(doc, ctx({ now: doc.expires_at })).reason, 'expired');
});

test('the route check: only the four prefixes, never a dot segment, an encoded one or a doubled slash', () => {
  for (const p of ['/api/reader/v1/session', '/api/observations/v1/authorized/snapshot', '/api/endpoints/v1/grants', '/.well-known/mecon/endpoints/v1/catalogue']) assert.deepEqual(routeAllowed(p), { ok: true }, p);
  for (const p of ['/api/session-lookup/v1/x', '/api/reader-core/v1/x', '/internal/health', '/api/reader/v10/x', '/', '/api/reader/v1']) assert.deepEqual(routeAllowed(p), { ok: false, reason: 'route_not_allowed' }, p);
  for (const p of ['/api/reader/v1/../x', '/api/reader/v1/./x', '/api/reader/v1/..', '//host/api/reader/v1/x', '/api/reader/v1/%2e%2e/x', '/api/reader/v1/%2E%2E/x', '/api/reader/v1/a%2fb', '/api/reader/v1/a%5cb', '/api/reader/v1/a\\b', 'api/reader/v1/x', 42]) assert.deepEqual(routeAllowed(p), { ok: false, reason: 'path_not_normal' }, String(p));
  assert.deepEqual(routeAllowed('/api/reader/v1/a.b/c..d'), { ok: true }, 'dots inside a segment are fine');
});

test('the reference parameters are the profile numbers the README quotes', () => {
  assert.equal(PARAMS.probe_interval_s, 15);
  assert.equal(PARAMS.down_after, 3);
  assert.equal(PARAMS.up_after, 3);
  assert.equal(PARAMS.hold_down_s, 60);
  assert.equal(PARAMS.hold_down_max_s, 900);
  assert.equal(PARAMS.stale_authz_s, 3600);
  assert.equal(PARAMS.exchange_ttl_s, 60);
  assert.equal(PARAMS.exchanged_session_max_s, 43200);
});

test('a case that replays wrongly is reported, and an unknown step is refused', () => {
  const doc = JSON.parse(readFileSync('endpoint-discovery/v1/cases/catalogue.json', 'utf8'));
  const c = JSON.parse(JSON.stringify(findCase(doc, 'cat-01')));
  assert.deepEqual(replayCase(c, world), []);
  c.steps[0].expect.version = 7;
  assert.match(replayCase(c, world).join(), /expected/);
  const d = JSON.parse(JSON.stringify(findCase(doc, 'cat-01')));
  d.steps.splice(1, 0, { do: 'teleport' });
  assert.match(replayCase(d, world).join(), /unknown step/);
});

test('the validator refuses a step that asserts nothing, and a case that does not end on an assertion', () => {
  refuses((r, w) => { const f = r('cases/catalogue.json'); delete findCase(f, 'cat-01').steps[0].expect; w('cases/catalogue.json', f); }, /asserts nothing/, 'an enrol with no expectation');
  refuses((r, w) => { const f = r('cases/switching.json'); const c = findCase(f, 'sw-01'); delete c.steps[c.steps.length - 1].expect; w('cases/switching.json', f); }, /asserts nothing/, 'a last step with no expectation');
  refuses((r, w) => { const f = r('cases/switching.json'); const c = findCase(f, 'sw-01'); c.steps.push({ do: 'advance', s: 1 }); w('cases/switching.json', f); }, /last step asserts nothing/, 'a case ending on time passing');
});

test('the validator refuses a rule no case cites, a rule that does not exist and a case citing one', () => {
  refuses((r, w) => { const p = r('profile.json'); p.rules.push({ id: 'zz-unused', text: 'A rule nobody exercises at all.' }); w('profile.json', p); }, /no case exercises the rule zz-unused/, 'an uncited rule');
  refuses((r, w) => { const f = r('cases/trust.json'); findCase(f, 'tr-01').rules.push('zz-missing'); w('cases/trust.json', f); }, /cites a rule that does not exist: zz-missing/, 'a rule that is not there');
  refuses((r, w) => { const p = r('profile.json'); p.rules.find((x) => x.id === 'id-proof').unverified = true; w('profile.json', p); }, /marked to verify/, 'a case citing a rule marked to verify');
  refuses((r, w) => { const p = r('profile.json'); p.rules.push({ ...p.rules[0] }); w('profile.json', p); }, /rule id repeats/, 'a repeated rule id');
});

test('the validator refuses a reason, a switch kind or a state that no case asserts', () => {
  refuses((r, w) => { const p = r('profile.json'); p.catalogue.refusals.push('zz_reason'); w('profile.json', p); }, /no case asserts the catalogue refusal zz_reason/, 'a catalogue refusal');
  refuses((r, w) => { const p = r('profile.json'); p.identity.refusals.push('zz_reason'); w('profile.json', p); }, /no case asserts the identity refusal zz_reason/, 'an identity refusal');
  refuses((r, w) => { const p = r('profile.json'); p.grant_refusals.push('zz_reason'); w('profile.json', p); }, /no case asserts the grant refusal zz_reason/, 'a grant refusal');
  refuses((r, w) => { const p = r('profile.json'); p.route_refusals.push('zz_reason'); w('profile.json', p); }, /no case asserts the route refusal zz_reason/, 'a route refusal');
  refuses((r, w) => { const p = r('profile.json'); p.switch_kinds.push('zz_kind'); w('profile.json', p); }, /no case asserts a switch of kind zz_kind/, 'a switch kind');
  refuses((r, w) => { const p = r('profile.json'); p.client_states.push('zz_state'); w('profile.json', p); }, /no case asserts the client state zz_state/, 'a client state');
  refuses((r, w) => { const p = r('profile.json'); p.attempt_states.push('zz_state'); w('profile.json', p); }, /no case asserts the attempt state zz_state/, 'an attempt state');
  refuses((r, w) => { const p = r('profile.json'); p.catalogue.states.push('zz_state'); w('profile.json', p); }, /no case asserts the catalogue state zz_state/, 'a catalogue state');
});

test('the validator refuses a refusal with no control step, a control that asserts no acceptance and a bad exemption', () => {
  refuses((r, w) => { const f = r('cases/catalogue.json'); for (const s of findCase(f, 'cat-02').steps) delete s.control; w('cases/catalogue.json', f); }, /no control step/, 'a refusal with no control');
  refuses((r, w) => { const f = r('cases/catalogue.json'); findCase(f, 'cat-02').steps.find((s) => s.control).expect = { accepted: false, reason: 'x' }; w('cases/catalogue.json', f); }, /control step must assert an acceptance/, 'a control that asserts a refusal');
  refuses((r, w) => { const f = r('cases/catalogue.json'); findCase(f, 'cat-09').control_exempt = 'short'; w('cases/catalogue.json', f); }, /control_exempt|must NOT have fewer/, 'a one-word exemption');
  refuses((r, w) => { const f = r('cases/catalogue.json'); delete findCase(f, 'cat-09').control_exempt; w('cases/catalogue.json', f); }, /no control step/, 'a refusal with an exemption removed');
  refuses((r, w) => { const f = r('cases/trust.json'); const c = f.cases.find((x) => /signs with a key/.test(x.title)); delete c.steps[1].expect.credentialed; w('cases/trust.json', f); }, /must also assert credentialed/, 'a refusal that does not assert no credential left');
});

test('the validator refuses a host name or an address that is not reserved, an issue number and a token', () => {
  const poison = (text) => (r, w, dir) => { writeFileSync(join(dir, 'README.md'), `${readFileSync(join(dir, 'README.md'), 'utf8')}\n${text}\n`); void r; void w; };
  refuses(poison('See www.realsite.com for more.'), /host name that is not reserved: www.realsite.com/, 'a real host name');
  refuses(poison('Also reader.something.cloud.'), /not reserved: reader.something.cloud/, 'a cloud host name');
  refuses(poison('Also host.example.net.'), /not reserved: host.example.net/, 'a look-alike domain');
  refuses(poison('The address is 8.8.8.8 here.'), /neither a documentation nor a private address: 8.8.8.8/, 'a public address');
  refuses(poison('The address is 100.64.1.1 here.'), /neither a documentation nor a private address: 100.64.1.1/, 'a carrier-grade address');
  refuses(poison(`Tracked as #${'12'}3 elsewhere.`), /issue-style number/, 'an issue number');
  refuses(poison('Authorization: Bearer abcdefghijkl'), /literal token/, 'a literal token');
  const fine = withCopy(poison('Fine: a.example.org, b.test, c.invalid, d.example, 10.1.2.3, 172.20.0.1, 192.168.4.5, 192.0.2.7, 198.51.100.7, 203.0.113.7, 1.0.0-draft.2 and Bearer <token>.'));
  assert.equal(fine.failures, 0, fine.messages);
  refuses(poison('Edge: 172.15.0.1.'), /172\.15\.0\.1/, 'just below the private range');
  refuses(poison('Edge: 172.32.0.1.'), /172\.32\.0\.1/, 'just above the private range');
  refuses(poison('Edge: 198.51.101.1.'), /198\.51\.101\.1/, 'just outside the second documentation range');
  refuses(poison('Edge: 192.169.0.1.'), /192\.169\.0\.1/, 'just outside 192.168');
  refuses(poison('Edge: 192.0.3.1.'), /192\.0\.3\.1/, 'just outside the documentation range');
});

test('the validator refuses a profile that differs from the reference, a README that leaves something out', () => {
  refuses((r, w) => { const p = r('profile.json'); p.parameters.hold_down_s = 59; w('profile.json', p); }, /parameters differ/, 'a changed parameter');
  refuses((r, w) => { const p = r('profile.json'); p.client_routes = p.client_routes.slice(1); w('profile.json', p); }, /client_routes differ/, 'a changed route list');
  refuses((r, w) => { const p = r('profile.json'); p.preference = ['cloud', 'local', 'proxy']; w('profile.json', p); }, /preference differs/, 'a changed preference');
  refuses((r, w) => { const p = r('profile.json'); p.web_preference = ['proxy', 'cloud']; w('profile.json', p); }, /web_preference differs/, 'a changed web preference');
  refuses((r, w) => { const p = r('profile.json'); p.routes[0].path = '/other/catalogue'; w('profile.json', p); }, /outside client_routes/, 'a route outside the client routes');
  refuses((r, w) => { const p = r('profile.json'); p.builds_on.reader_api = 'mecon-reader-api/9.9.9'; w('profile.json', p); }, /builds_on.reader_api/, 'a version the sibling does not carry');
  refuses((r, w) => { const p = r('profile.json'); p.version = '1.0.0-draft.9'; w('profile.json', p); }, /version 1.0.0-draft.9/, 'a version that is not the reference');
  refuses((r, w) => { const p = r('profile.json'); p.browser_constraints.push({ id: 'bc-zz', constraint: 'x', effect: 'y' }); w('profile.json', p); }, /browser constraint bc-zz/, 'a browser constraint the README omits');
  refuses((r, w, dir) => { writeFileSync(join(dir, 'README.md'), readFileSync(join(dir, 'README.md'), 'utf8').replace('cases/negative.json', 'cases/other.json')); void r; void w; }, /does not reference cases\/negative.json/, 'a case file the README omits');
  refuses((r, w, dir) => { writeFileSync(join(dir, 'README.md'), readFileSync(join(dir, 'README.md'), 'utf8').replace('Version `1.0.0-draft.4`', 'Version 1')); void r; void w; }, /does not state the profile version/, 'a README that omits the version');
});

test('the validator refuses a world, an example or a case that the schemas must refuse', () => {
  refuses((r, w) => { const x = r('fixtures/examples.json'); x.invalid.catalogue_http_origin = x.catalogue; w('fixtures/examples.json', x); }, /should be refused/, 'an invalid catalogue that passes');
  refuses((r, w) => { const x = r('fixtures/examples.json'); delete x.catalogue.signature; w('fixtures/examples.json', x); }, /should pass/, 'a golden catalogue that fails');
  refuses((r, w) => { const x = r('fixtures/examples.json'); x.catalogue.version = 5; w('fixtures/examples.json', x); }, /not what the reference signs/, 'a golden catalogue that is not the reference signature');
  refuses((r, w) => { const x = r('fixtures/examples.json'); x.invalid.handoff_with_a_credential = x.handoff; w('fixtures/examples.json', x); }, /should be refused/, 'a handoff with a credential accepted');
  refuses((r, w) => { const x = r('fixtures/examples.json'); x.invalid.identity_bad_scope = x.identity; w('fixtures/examples.json', x); }, /should be refused/, 'an identity answer with a bad scope accepted');
  refuses((r, w) => { const x = r('fixtures/world.json'); x.catalogues['cat-v1'].body.deployment_id = `dep_${'0'.repeat(32)}`; w('fixtures/world.json', x); }, /not its genesis key's/, 'a deployment id that is not the genesis key hash');
  refuses((r, w) => { const x = r('fixtures/world.json'); x.catalogues['cat-v1'].body.endpoints[0].id = 'ep-missing'; w('fixtures/world.json', x); }, /not in the world/, 'a catalogue endpoint the world lacks');
  refuses((r, w) => { const x = r('fixtures/world.json'); x.endpoints['ep-local'].instance = 'Z9'; w('fixtures/world.json', x); }, /unknown instance/, 'an endpoint on an unknown instance');
  refuses((r, w) => { const x = r('fixtures/world.json'); x.synthetic = false; w('fixtures/world.json', x); }, /contract or synthetic flag/, 'a world not marked synthetic');
  refuses((r, w) => { const f = r('cases/trust.json'); f.synthetic = false; w('cases/trust.json', f); }, /cases\/trust.json/, 'a case file not marked synthetic');
  refuses((r, w) => { const f = r('cases/trust.json'); f.contract = 'mecon-endpoint-discovery/9.9.9'; w('cases/trust.json', f); }, /contract mecon-endpoint-discovery\/9.9.9/, 'a case file of another version');
  refuses((r, w) => { const f = r('cases/trust.json'); findCase(f, 'tr-02').id = 'tr-01'; w('cases/trust.json', f); }, /id repeats/, 'a repeated case id');
  refuses((r, w) => { const f = r('cases/trust.json'); findCase(f, 'tr-01').steps[0].do = 'teleport'; w('cases/trust.json', f); }, /cases\/trust.json/, 'a verb the schema does not list');
  refuses((r, w) => { const p = r('profile.json'); delete p.rules; w('profile.json', p); }, /profile.json does not match/, 'a profile without rules');
});

test('the shipped cases keep the properties the checks rely on', () => {
  const cases = ['catalogue', 'trust', 'sessions', 'selection', 'switching', 'reconcile', 'commands', 'invitation', 'negative'].flatMap((g) => JSON.parse(readFileSync(`endpoint-discovery/v1/cases/${g}.json`, 'utf8')).cases);
  assert.equal(cases.length, 112);
  assert.equal(new Set(cases.map((c) => c.id)).size, 112);
  for (const c of cases) assert.ok(c.steps.at(-1).expect, `${c.id} ends on an assertion`);
  assert.ok(cases.filter((c) => c.steps.some((s) => s.control)).length >= 20, 'at least twenty cases carry a control');
  assert.equal(cases.filter((c) => c.control_exempt).length, 1);
});

test('the validator refuses an invitation refusal no case asserts, and an invitation section that differs from the reference', () => {
  refuses((r, w) => { const p = r('profile.json'); p.invitation.refusals.push('zz_reason'); w('profile.json', p); }, /no case asserts the invitation refusal zz_reason/, 'an invitation refusal');
  refuses((r, w) => { const p = r('profile.json'); p.invitation.max_length = 4096; w('profile.json', p); }, /invitation differs from the reference/, 'a changed length');
  refuses((r, w) => { const p = r('profile.json'); p.invitation.token_header = 'X-Invite'; w('profile.json', p); }, /invitation differs from the reference/, 'a changed header');
  refuses((r, w) => { const p = r('profile.json'); p.invitation.refusals = p.invitation.refusals.slice(1); w('profile.json', p); }, /invitation differs from the reference/, 'a dropped refusal');
  refuses((r, w) => { const x = r('fixtures/examples.json'); delete x.invitation.invite_token; w('fixtures/examples.json', x); }, /should pass/, 'a golden invitation that fails');
  refuses((r, w) => { const x = r('fixtures/examples.json'); x.invalid.invitation_without_token_field = x.invitation; w('fixtures/examples.json', x); }, /should be refused/, 'an invitation with no token field that passes');
  refuses((r, w) => { const x = r('fixtures/examples.json'); x.invalid.invitation_http_origin = x.invitation; w('fixtures/examples.json', x); }, /should be refused/, 'an invalid parsed invitation that passes');
  refuses((r, w) => { const x = r('fixtures/examples.json'); x.invalid.invitation_padded_token = x.invitation; w('fixtures/examples.json', x); }, /should be refused/, 'a padded token that passes');
  refuses((r, w) => { const x = r('fixtures/examples.json'); x.invalid.invitation_short_token = x.invitation; w('fixtures/examples.json', x); }, /should be refused/, 'a short token that passes');
  refuses((r, w) => { const x = r('fixtures/examples.json'); x.invalid.invitation_origin_with_path = x.invitation; w('fixtures/examples.json', x); }, /should be refused/, 'an origin with a path that passes');
  refuses((r, w) => { const f = r('cases/invitation.json'); const c = findCase(f, 'inv-05'); c.steps = c.steps.filter((s) => !s.control); w('cases/invitation.json', f); }, /no control step/, 'an invitation refusal with no control');
});

// ---- the invitation parser, tested directly
const D = 'dep_0123456789abcdef0123456789abcdef';
const TK = 'AbCdEfGhIjKlMnOpQrSt_-';
const L = 'https://link.example.org/join';
const O = 'https%3A%2F%2Fcloud.example.org';
const OK = { accepted: true, deployment_id: D, bootstrap_origin: 'https://cloud.example.org', invite_token: null };
const why = (t) => parseInvitation(t).reason;

test('an invitation is read from its fragment: the fields, the origin apart from the link, the token', () => {
  assert.deepEqual(parseInvitation(`${L}#v=1&d=${D}&o=${O}`), OK);
  assert.deepEqual(parseInvitation(`${L}#v=1&d=${D}&o=${O}&i=${TK}`), { ...OK, invite_token: TK });
  assert.deepEqual(parseInvitation(`https://elsewhere.example.org:9/x?y=1#o=${O}&d=${D}&v=1`), OK, 'the host, the path and the order of the fields do not matter');
  assert.equal(parseInvitation(`${L}#v=1&d=${D}&o=https%3A%2F%2Flink.example.org`).bootstrap_origin, 'https://link.example.org');
  assert.equal(parseInvitation(`${L}#v=1&d=${D}&o=https%3A%2F%2Fother.example.org%3A8443`).bootstrap_origin, 'https://other.example.org:8443', 'an origin other than the link host');
  assert.equal(parseInvitation(`${L}#v=1&d=${D}&o=https://cloud.example.org`).accepted, true, 'an origin that was not encoded');
  assert.equal(parseInvitation(`${L}#v=1&d=${D}&o=${O}&i=${'A'.repeat(22)}`).accepted, true);
  assert.equal(parseInvitation(`${L}#v=1&d=${D}&o=${O}&i=${'A'.repeat(86)}`).accepted, true);
});

test('every refusal of the invitation is its own code, in the stated order', () => {
  assert.equal(why(`http://link.example.org/#v=1&d=${D}&o=${O}`), 'not_https');
  assert.equal(why(undefined), 'not_https');
  assert.equal(why(`${L}#v=1&d=${D}&o=${O}&x=${'a'.repeat(2048)}`), 'too_long');
  assert.equal(why(`http://link.example.org/#${'a'.repeat(2100)}`), 'not_https', 'https is checked before the length');
  assert.equal(parseInvitation(`${L}#v=1&d=${D}&o=${O}&x=${'a'.repeat(2048 - `${L}#v=1&d=${D}&o=${O}&x=`.length)}`).accepted, true, 'exactly 2048');
  assert.equal(why(`${L}?v=1&d=${D}&o=${O}`), 'missing_field');
  assert.equal(why(`${L}#d=${D}&o=${O}`), 'missing_field');
  assert.equal(why(`${L}#v=1&o=${O}`), 'missing_field');
  assert.equal(why(`${L}#v=1&d=${D}`), 'missing_field');
  assert.equal(why(`${L}#v=2&d=${D}&o=${O}`), 'unsupported_version');
  assert.equal(why(`${L}#v=2&d=${D}&o=${O}&d=${D}`), 'unsupported_version', 'the version is checked before the repeats');
  assert.equal(why(`${L}#v=1&v=1&d=${D}&o=${O}`), 'repeated_field');
  assert.equal(why(`${L}#v=1&d=${D}&o=${O}&o=${O}`), 'repeated_field');
  assert.equal(why(`${L}#v=1&d=${D}&d=${D}&o=${O}`), 'repeated_field');
  assert.equal(why(`${L}#v=1&d=${D}&o=${O}&i=${TK}&i=${TK}`), 'repeated_field');
  assert.equal(why(`${L}#v=1&d=bad&d=bad&o=http%3A%2F%2Fx`), 'repeated_field', 'the repeats are checked before the values');
  assert.equal(why(`${L}#v=1&d=bad&o=${O}`), 'bad_field');
  assert.equal(why(`${L}#v=1&d=${D.toUpperCase()}&o=${O}`), 'bad_field');
  assert.equal(why(`${L}#v=1&d=bad&o=http%3A%2F%2Fx`), 'bad_field', 'd is checked before o');
  assert.equal(why(`${L}#v=1&d=${D}&o=${O}%`), 'bad_field');
  assert.equal(why(`${L}#v=1&d=${D}&o=${O}&i=${TK.slice(1)}`), 'bad_field');
  assert.equal(why(`${L}#v=1&d=${D}&o=${O}&i=${'A'.repeat(87)}`), 'bad_field');
  assert.equal(why(`${L}#v=1&d=${D}&o=${O}&i=${TK.slice(0, 20)}+/`), 'bad_field', 'standard base64 characters');
  assert.equal(why(`${L}#v=1&d=${D}&o=${O}&i=${TK.slice(0, 20)}=_`), 'bad_field', 'padding');
  assert.equal(why(`${L}#v=1&d=${D}&o=http%3A%2F%2Fcloud.example.org&i=bad`), 'bad_origin', 'o is checked before i');
  for (const o of ['http%3A%2F%2Fa.example.org', 'https%3A%2F%2Fa.example.org%2Fp', 'https%3A%2F%2Fa.example.org%3Fq', 'https%3A%2F%2Fu%40a.example.org', 'https%3A%2F%2FA.example.org', 'https%3A%2F%2Fa.example.org%23f', 'https%3A%2F%2Fa.example.org%3A', 'https%3A%2F%2Fa.example.org%3A123456']) assert.equal(why(`${L}#v=1&d=${D}&o=${o}`), 'bad_origin', o);
});

test('an unknown name is ignored, a name is not percent-decoded, and the QR payload is the link', () => {
  assert.deepEqual(parseInvitation(`${L}#v=1&d=${D}&o=${O}&x=1&x=2&flag&&y=%`), OK);
  assert.deepEqual(parseInvitation(`${L}#%76=2&v=1&d=${D}&o=${O}`), OK);
  assert.equal(why(`${L}#V=1&d=${D}&o=${O}`), 'missing_field', 'names are case sensitive');
  const link = `${L}#v=1&d=${D}&o=${O}&i=${TK}`;
  assert.equal(qrPayload(link), link);
  assert.deepEqual(scanQr(link), parseInvitation(link));
  assert.deepEqual(scanQr(link.replace(L, 'https://scan.example.org/z')), parseInvitation(link));
  assert.equal(scanQr(link.replace('https:', 'http:')).reason, 'not_https');
  assert.equal(INVITATION.max_length, 2048);
  assert.equal(INVITATION.token_header, 'Mecon-Invite');
});

test('a typed URL is a single endpoint unless it carries a Deployment id, and http is refused', () => {
  assert.deepEqual(typedUrl('https://self.example.org'), { accepted: true, mode: 'single_endpoint', origin: 'https://self.example.org' });
  assert.equal(typedUrl('https://self.example.org:8443/a/b?c=1#e').origin, 'https://self.example.org:8443');
  assert.equal(typedUrl('https://Self.Example.org').origin, 'https://self.example.org');
  assert.equal(typedUrl('https://self.example.org/#v=1&o=x').mode, 'single_endpoint', 'no d: not an invitation');
  assert.equal(typedUrl('http://self.example.org').reason, 'not_https');
  assert.equal(typedUrl('self.example.org').reason, 'not_https');
  assert.equal(typedUrl(undefined).reason, 'not_https');
  assert.equal(typedUrl('https://u:p@self.example.org').reason, 'bad_origin');
  assert.equal(typedUrl('https://u@self.example.org').reason, 'bad_origin');
  assert.equal(typedUrl('https://').reason, 'bad_origin');
  assert.equal(typedUrl(`https://self.example.org/#x=${'a'.repeat(2100)}`).reason, 'too_long');
  assert.deepEqual(typedUrl(`${L}#v=1&d=${D}&o=${O}`), { mode: 'invitation', ...OK });
  assert.equal(typedUrl(`${L}#d=${D}`).reason, 'missing_field', 'with a d it is read as an invitation, and refused as one');
});

// ---- the fake world and client, tested directly
const ALL = ['ep-local', 'ep-cloud', 'ep-proxy', 'ep-lan', 'ep-foreign'];
const mk = (setup = {}) => {
  const spec = JSON.parse(JSON.stringify(world));
  const w = new FakeWorld(spec);
  const c = new FakeClient({ client: 'native', enrolled: { via: 'ep-local', deployment: 'D1' }, ...setup }, w, spec);
  for (const ep of setup.login ?? []) c.signIn(ep);
  return { w, c, spec };
};
const grantOf = (w, over = {}) => {
  const body = { iss: 'L1', aud: 'C1', user: 'u1', jti: 'j1', exp: w.now + 60, session_exp: w.now + 3600, deployment_id: DEP, ...over };
  return { ...body, signature: sign('key-l1', body) };
};

test('the world checks a grant: Deployment named in it, expiry to the second, replay, lifetime of the session it makes', () => {
  const { w } = mk();
  const C1 = w.instances.C1;
  assert.equal(w.exchange(C1, grantOf(w, { deployment_id: deploymentIdOf('key-d2-root') })).code, 'foreign_deployment');
  assert.equal(w.exchange(C1, grantOf(w, { exp: 0, jti: 'a' })).code, 'grant_expired');
  assert.equal(w.exchange(C1, grantOf(w, { exp: 1, jti: 'b' })).status, 200);
  const short = w.exchange(C1, grantOf(w, { session_exp: 100, jti: 'c' }));
  assert.equal(short.expires, 100, 'a session never outlives the one it came from');
  const long = w.exchange(C1, grantOf(w, { session_exp: 10 ** 9, jti: 'd' }));
  assert.equal(long.expires, PARAMS.exchanged_session_max_s, 'and never lasts more than twelve hours');
  assert.equal(w.exchange(C1, grantOf(w, { jti: 'c' })).code, 'grant_replayed');
});

test('the world: stale authorization applies to an instance with peers, to grants and exchanged sessions only, and ends at a convergence', () => {
  const { w } = mk();
  const all = Object.keys(w.endpoints);
  w.instances.L1.sessions.set('s-login', { user: 'u1', via: 'login', expires: 10 ** 9 });
  w.instances.L1.sessions.set('s-ex', { user: 'u1', via: 'exchange', expires: 10 ** 9 });
  w.partitioned = true;
  w.now = PARAMS.stale_authz_s;
  assert.equal(w.authzAge(w.instances.L1), PARAMS.stale_authz_s);
  assert.equal(w.serve('ep-local', all, { op: 'grant', sid: 's-login', audience: 'C1' }).status, 200, 'not yet over the limit');
  assert.equal(w.serve('ep-local', all, { op: 'send', sid: 's-ex', attempt: 'a', outcome: 'ok' }).status, 201, 'not yet over the limit');
  w.now += 1;
  assert.equal(w.serve('ep-local', all, { op: 'grant', sid: 's-login', audience: 'C1' }).code, 'authorization_stale');
  assert.equal(w.serve('ep-local', all, { op: 'send', sid: 's-ex', attempt: 'b', outcome: 'ok' }).code, 'authorization_stale');
  assert.equal(w.serve('ep-local', all, { op: 'send', sid: 's-login', attempt: 'c', outcome: 'ok' }).status, 201, 'its own sign-in still sends');
  assert.equal(w.authzAge(w.instances.X2), 0, 'an instance with no peers is never stale');
  w.converge();
  assert.equal(w.authzAge(w.instances.L1), 0, 'a convergence resets the age');
  assert.equal(w.serve('ep-local', all, { op: 'send', sid: 's-ex', attempt: 'd', outcome: 'ok' }).status, 201);
});

test('the world: sessions end, sign-out removes them at the server, a disabled user cannot sign in, and a probe carries no credential', () => {
  const { w } = mk();
  const all = Object.keys(w.endpoints);
  const s = w.login('ep-local', all, 'u1');
  assert.equal(w.serve('ep-local', all, { op: 'session', sid: s.sid }).status, 200);
  w.instances.L1.sessions.get(s.sid).expires = w.now + 5;
  w.now += 4;
  assert.equal(w.serve('ep-local', all, { op: 'session', sid: s.sid }).status, 200);
  w.now += 1;
  assert.equal(w.serve('ep-local', all, { op: 'session', sid: s.sid }).status, 401, 'an expired session is refused at the second it ends');
  const s2 = w.login('ep-local', all, 'u1');
  assert.equal(w.serve('ep-local', all, { op: 'logout', sid: s2.sid }).status, 204);
  assert.equal(w.serve('ep-local', all, { op: 'session', sid: s2.sid }).status, 401, 'sign-out ends the session at the server');
  w.instances.L1.disabled.add('u9');
  assert.equal(w.login('ep-local', all, 'u9').code, 'user_not_authorized');
  assert.equal(w.serve('ep-cloud', all, { op: 'catalogue' }).status, 200);
  assert.equal(w.endpoints['ep-cloud'].credentialed, 0, 'a catalogue fetch carries no credential');
});

test('the client: the first requests carry no credential, and a jump counts as convergence', () => {
  const { c } = mk({ enrolled: { via: 'ep-cloud', deployment: 'D1' } });
  assert.equal(c.view().credentialed['ep-cloud'], 0);
  const { c: d, w } = mk({ login: ['ep-local'] });
  d.advance(2);
  d.jump(5000);
  w.partitioned = true;
  assert.equal(w.authzAge(w.instances.L1), 0, 'a long absence is not a partition');
});

test('the client: a web client never probes or selects a local endpoint or a pinned one, and a native client does', () => {
  const web = mk({ client: 'web', login: ['ep-cloud', 'ep-proxy'], enrolled: { via: 'ep-cloud', deployment: 'D1' } });
  web.c.adopt(signCatalogue(world.catalogues['cat-v2']));
  web.c.advance(40);
  const v = web.c.view();
  assert.deepEqual([v.status['ep-local'], v.status['ep-lan']], ['unsupported', 'unsupported']);
  assert.deepEqual([v.requests['ep-local'], v.requests['ep-lan'], v.probes['ep-local']], [0, 0, 0]);
  assert.equal(v.active, 'ep-cloud');
  const native = mk({ login: ['ep-local'] });
  native.c.adopt(signCatalogue(world.catalogues['cat-v2']));
  native.c.advance(40);
  assert.equal(native.c.view().status['ep-local'], 'up');
  assert.equal(native.c.view().status['ep-lan'], 'up');
  assert.deepEqual(['cloud', 'proxy'], WEB_KINDS);
  assert.ok(native.c.view().requests['ep-local'] > 0, 'a native client does ask a local endpoint to prove itself');
  const cloud = web.c.eps['ep-cloud'];
  assert.equal(web.c.unsupported(cloud), false);
  cloud.tls = { mode: 'pinned_spki', pins: ['x'] };
  assert.equal(web.c.unsupported(cloud), true, 'a web client never uses a pinned endpoint, of whatever kind');
  assert.equal(native.c.unsupported(native.c.eps['ep-lan']), false);
});

test('the client: the catalogue it drops takes its sessions, its place and its activity with it', () => {
  const { c, w } = mk({ login: ['ep-proxy'] });
  c.advance(2);
  assert.equal(c.active, 'ep-proxy');
  assert.ok(c.persist.sessions['ep-proxy']);
  for (const ep of Object.values(w.endpoints)) ep.catalogue = 'cat-v3-no-proxy';
  assert.equal(c.forceRefresh().version, 3);
  assert.equal(c.persist.sessions['ep-proxy'], undefined, 'its session record is deleted');
  assert.equal(c.active, null, 'and it is no longer the active endpoint');
  assert.equal('ep-proxy' in c.eps, false);
});

test('the client: a 401 on a send or on the stream drops the session and asks for a sign-in; a refused endpoint stays refused', () => {
  const { c, w } = mk({ login: ['ep-local'] });
  c.advance(2);
  c.draft('d1', 'x');
  w.instances.L1.sessions.clear();
  const r = c.send('a1', 'd1', ['ok']);
  assert.equal(r.state, 'waiting', 'a 401 keeps the attempt');
  assert.equal(r.wait, 'unauthenticated');
  assert.equal(c.persist.sessions['ep-local'], undefined);
  const { c: d, w: w2 } = mk({ login: ['ep-local'] });
  d.advance(2);
  w2.instances.L1.sessions.clear();
  d.advance(1);
  assert.equal(d.state, 'needs_signin');
  assert.equal(d.persist.sessions['ep-local'], undefined);
  const { c: e, w: w3 } = mk({ login: ['ep-local'] });
  w3.endpoints['ep-cloud'].identity = { key: 'key-rogue' };
  e.advance(2);
  assert.equal(e.view().status['ep-cloud'], 'refused');
  w3.endpoints['ep-cloud'].identity = null;
  w3.endpoints['ep-cloud'].mode = 'blackhole';
  e.advance(120);
  assert.equal(e.view().status['ep-cloud'], 'refused', 'a refusal is cleared only by a right answer, never by silence');
});

test('the client: a return needs the hold-down on the endpoint it is leaving, and a loss counts as early up to the second', () => {
  const { c } = mk({ login: ['ep-local', 'ep-cloud', 'ep-proxy'] });
  c.advance(100);
  assert.equal(c.active, 'ep-local');
  c.active = 'ep-cloud'; c.activeSince = c.now;
  c.decide();
  assert.equal(c.active, 'ep-cloud', 'just arrived: no return yet');
  c.activeSince = c.now - 59;
  c.decide();
  assert.equal(c.active, 'ep-cloud', 'one second short');
  c.activeSince = c.now - 60;
  c.decide();
  assert.equal(c.active, 'ep-local');
  c.unstable = {};
  c.activeSince = c.now - 299;
  c.lose(c.eps['ep-local']);
  assert.equal(c.unstable['ep-local'], 1, '299 seconds is early');
  c.unstable = {};
  c.activeSince = c.now - 300;
  c.lose(c.eps['ep-local']);
  assert.equal(c.unstable['ep-local'], undefined, '300 seconds is not');
});

test('the client: a failover does not wait for a send in flight, even when it is the session that is lost', () => {
  const { c } = mk({ login: ['ep-local', 'ep-cloud', 'ep-proxy'] });
  c.advance(2);
  c.draft('d1', 'x');
  assert.equal(c.send('a1', 'd1', ['pending']).state, 'posting');
  delete c.persist.sessions['ep-local'];
  c.advance(1);
  assert.equal(c.active, 'ep-cloud');
  assert.equal(c.persist.attempts.a1.state, 'ambiguous');
});

test('the client: availability is measured from ten probes and a limit of exactly 80 percent is healthy', () => {
  const { c } = mk({ login: ['ep-local'] });
  c.advance(2);
  const e = c.eps['ep-local'];
  e.window = Array(9).fill(0);
  assert.equal(c.degraded(e), false, 'nine probes are too few to judge');
  e.window = Array(10).fill(0);
  assert.equal(c.degraded(e), true);
  e.window = [1, 1, 1, 1, 1, 1, 1, 1, 0, 0];
  assert.equal(c.degraded(e), false, '8 of 10 is the limit and passes');
  e.window = [1, 1, 1, 1, 1, 1, 1, 0, 0, 0];
  assert.equal(c.degraded(e), true);
  e.status = 'down';
  assert.equal(c.degraded(e), false, 'only an endpoint that is up can be degraded');
});

test('the client: probing slows while nothing answers and is quick again after an answer', () => {
  const { c } = mk({ login: ['ep-local'] });
  c.advance(2);
  c.roam([]);
  c.advance(300);
  const slow = c.view().probes['ep-local'];
  c.roam(ALL);
  c.advance(5);
  assert.equal(c.view().status['ep-local'], 'up');
  const before = c.view().probes['ep-local'];
  c.roam([]);
  c.advance(100);
  const second = c.view().probes['ep-local'] - before;
  assert.ok(slow <= 11, `the first outage is probed ${slow} times in 300 seconds, not every 15`);
  assert.equal(second, 5, 'a second outage starts at the quick interval again');
});

test('the client: a send needs a draft, a check needs an ambiguous attempt it can reach, a new attempt needs the old one', () => {
  const { c } = mk({ login: ['ep-local', 'ep-cloud', 'ep-proxy'] });
  c.advance(2);
  assert.deepEqual(c.send('a0', 'no-draft', ['ok']), { posted: false, reason: 'no_draft' });
  c.draft('d1', 'x');
  assert.equal(c.send('a1', 'd1', ['ok']).state, 'accepted');
  assert.deepEqual(c.recheck('a1'), { rechecked: false, reason: 'not_ambiguous' });
  assert.deepEqual(c.recheck('nope'), { rechecked: false, reason: 'not_ambiguous' });
  assert.equal(c.send('a2', 'd1', ['lost_response']).state, 'ambiguous');
  delete c.persist.sessions['ep-local'];
  delete c.persist.sessions['ep-proxy'];
  assert.deepEqual(c.recheck('a2'), { rechecked: false, reason: 'instance_unreachable' }, 'an endpoint with no session is not posted to');
  assert.deepEqual(c.newAttempt('a3', 'd1', 'nope'), { posted: false, reason: 'no_such_attempt' });
});

test('the validator reports a case whose replay crashes, and a refusal whose control was removed from a refresh case', () => {
  refuses((r, w) => { const f = r('cases/trust.json'); findCase(f, 'tr-01').steps.unshift({ do: 'net', target: 'ep-nope', mode: 'ok' }); w('cases/trust.json', f); }, /replay crashed/, 'a step on an endpoint that does not exist');
  refuses((r, w) => { const f = r('cases/catalogue.json'); for (const s of findCase(f, 'cat-06').steps) delete s.control; w('cases/catalogue.json', f); }, /no control step/, 'a rollback refusal with no control');
});

test('the catalogue check: every link of a chain must start where the last ended and the chain must end at the signing key', () => {
  const chained = (chain, root) => signCatalogue({ ...world.catalogues['cat-rot-new'], signed_by: root, chain, body: { ...world.catalogues['cat-rot-new'].body, root_label: root } });
  const ok = chained([['key-d1-root', 'key-d1-n1']], 'key-d1-n1');
  assert.deepEqual(checkCatalogue(ok, enrolCtx), { ok: true });
  assert.equal(checkCatalogue(chained([['key-d1-other', 'key-d1-n1']], 'key-d1-n1'), enrolCtx).reason, 'bad_chain', 'a link that does not start at the genesis key');
  assert.equal(checkCatalogue(chained([['key-d1-root', 'key-d1-other']], 'key-d1-n1'), enrolCtx).reason, 'bad_chain', 'a chain that does not end at the signing key');
  const two = chained([['key-d1-root', 'key-a'], ['key-b', 'key-d1-n1']], 'key-d1-n1');
  assert.equal(checkCatalogue(two, enrolCtx).reason, 'bad_chain', 'a gap between two links');
  assert.equal(checkCatalogue(two, { pinned, now: 100 }).reason, 'bad_chain', 'the same gap for a client that holds the root');
  const fine = chained([['key-d1-root', 'key-a'], ['key-a', 'key-d1-n1']], 'key-d1-n1');
  assert.deepEqual(checkCatalogue(fine, enrolCtx), { ok: true });
  assert.deepEqual(checkCatalogue(fine, { pinned, now: 100 }), { ok: true });
});

test('the catalogue forms: a public form lists no private entry, the world gives it to a caller with no entitlement, and a full form to the others', () => {
  assert.equal(isPrivateEntry({ origin: 'https://192.168.1.20:8443', tls: { mode: 'public_ca' } }), true);
  assert.equal(isPrivateEntry({ origin: 'https://local.example.org', tls: { mode: 'pinned_spki', pins: ['x'] } }), true);
  assert.equal(isPrivateEntry({ origin: 'https://local.example.org', tls: { mode: 'public_ca' } }), false);
  assert.equal(isPrivateEntry({ origin: 'https://10.0.0.1', tls: { mode: 'public_ca' } }), true);
  assert.equal(checkCatalogue(cat('cat-bad-public'), enrolCtx).reason, 'address_in_public_form');
  assert.deepEqual(checkCatalogue(cat('cat-v2'), enrolCtx), { ok: true });
  const { w } = mk({ login: ['ep-local'] });
  const all = Object.keys(w.endpoints);
  w.endpoints['ep-cloud'].catalogue = 'cat-v2';
  const form = (req) => w.serve('ep-cloud', all, { op: 'catalogue', ...req }).doc.form;
  assert.equal(form({}), 'public');
  assert.equal(form({ invitation: true }), 'full');
  w.instances.C1.sessions.set('s', { user: 'u1', via: 'login', expires: 100 });
  assert.equal(form({ sid: 's' }), 'full');
  assert.equal(form({ sid: 'unknown' }), 'public', 'an unknown session is no entitlement');
  w.now = 100;
  assert.equal(form({ sid: 's' }), 'public', 'nor is an ended one');
  w.now = 0;
  w.instances.C1.disabled.add('u1');
  assert.equal(form({ sid: 's' }), 'public', 'nor one of a disabled user');
});

test('the validator refuses a decision the README does not carry or that names a rule that does not exist', () => {
  refuses((r, w) => { const p = r('profile.json'); p.decisions[0].decision += ' Changed.'; w('profile.json', p); }, /decision dc-repost verbatim/, 'a decision the README lacks');
  refuses((r, w) => { const p = r('profile.json'); p.decisions[0].rules = ['zz-missing']; w('profile.json', p); }, /names a rule that does not exist: zz-missing/, 'a decision naming no rule');
});

test('the committed generated files are what the generators produce', () => {
  const r = spawnSync('node', ['scripts/gen-endpoint-discovery.mjs', '--check'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr + r.stdout);
});

test('the client: a public refresh keeps held private entries, except those of an instance it revokes', () => {
  const { c, w } = mk({ login: ['ep-local'] });
  w.endpoints['ep-local'].catalogue = 'cat-v2';
  c.adopt(signCatalogue(world.catalogues['cat-v2']));
  assert.ok('ep-lan' in c.eps);
  w.endpoints['ep-cloud'].catalogue = 'cat-v3-revoked-local';
  c.adopt(signCatalogue(world.catalogues['cat-v3-revoked-local']));
  assert.deepEqual(Object.keys(c.eps), ['ep-cloud'], 'the local instance is revoked and so is its address literal');
});

test('the client: a signed-in refresh is given the full form and so learns an address-literal entry; one with no session does not', () => {
  const signedIn = mk({ login: ['ep-local'] });
  signedIn.c.advance(2);
  signedIn.w.endpoints['ep-local'].catalogue = 'cat-v2';
  assert.equal(signedIn.c.forceRefresh().version, 2);
  assert.ok('ep-lan' in signedIn.c.eps, 'the full form added the pinned entry');
  const anonymous = mk();
  anonymous.c.advance(2);
  anonymous.w.endpoints['ep-local'].catalogue = 'cat-v2';
  assert.equal(anonymous.c.forceRefresh().version, 2);
  assert.equal('ep-lan' in anonymous.c.eps, false, 'the public form did not');
});

test('the sends: only 400, 403, 404, 409 and 422 are definite; 401 and 429 are not among them', () => {
  assert.deepEqual(DEFINITE_REFUSALS, [400, 403, 404, 409, 422]);
  assert.equal(DEFINITE_REFUSALS.includes(401), false);
  assert.equal(DEFINITE_REFUSALS.includes(429), false);
});

test('the identity route: 600 answers a minute per source and endpoint, then 429 with the time left, to the second', () => {
  const { w } = mk();
  const all = Object.keys(w.endpoints);
  const ask = (ep, source) => w.identity(ep, 'n1', all, source);
  assert.equal(PARAMS.identity_rate_per_min, 600);
  for (let k = 0; k < 600; k++) assert.equal(ask('ep-local', 'a').err, undefined);
  const over = ask('ep-local', 'a');
  assert.deepEqual([over.err, over.retry_after], ['throttled', 60]);
  assert.equal(ask('ep-local', 'b').err, undefined, 'another source has its own share');
  assert.equal(ask('ep-cloud', 'a').err, undefined, 'and another endpoint its own');
  w.now = 59;
  assert.deepEqual([ask('ep-local', 'a').err, ask('ep-local', 'a').retry_after], ['throttled', 1]);
  w.now = 60;
  assert.equal(ask('ep-local', 'a').err, undefined, 'the share is back at the sixtieth second');
  assert.equal(w.identity('ep-local', 'n1', all, 'a').catalogue_version, undefined);
  assert.equal(w.identity('ep-cloud', 'n2', all, 'z').body.catalogue_version, 1, 'the answer names the catalogue version served');
});

test('the client: a 429 on the identity route is no failure and no proof, and the next probe waits Retry-After', () => {
  const { c, w } = mk({ login: ['ep-local'] });
  const real = w.identity.bind(w);
  w.identity = (ep, ...rest) => (ep === 'ep-local' ? { err: 'throttled', retry_after: 30 } : real(ep, ...rest));
  c.advance(1);
  const e = c.eps['ep-local'];
  assert.deepEqual([e.status, e.fails, e.next], ['unknown', 0, 31]);
  assert.equal(c.view().refused['ep-local'], undefined);
});

test('the catalogue check: one version, one document per form; an equal version is accepted only if it is the same document', () => {
  const held = cat('cat-v1');
  const ctx = (extra = {}) => ({ pinned: { ...pinned, version: 1, digests: { [held.form]: digestOf(held) } }, now: 100, ...extra });
  assert.deepEqual(checkCatalogue(held, ctx()), { ok: true });
  assert.equal(checkCatalogue(cat('cat-v1-alt'), ctx()).reason, 'version_conflict');
  assert.deepEqual(checkCatalogue(cat('cat-v2'), ctx()), { ok: true }, 'a higher version is no conflict');
  const otherForm = { ...held, form: 'full', endpoints: held.endpoints };
  assert.deepEqual(checkCatalogue(signCatalogue({ ...world.catalogues['cat-v1'], body: { ...world.catalogues['cat-v1'].body, form: 'full' } }), ctx()), { ok: true }, 'a document of the other form is compared with that form only');
  void otherForm;
  assert.deepEqual(checkCatalogue(cat('cat-v1-alt'), ctx({ pinned: { ...pinned, version: 1 } })), { ok: true }, 'with no digest held for the version there is nothing to compare');
});

test('the client: an endpoint that names a newer catalogue is asked for it at once, and one that cannot show it is refused', () => {
  const { c, w } = mk({ enrolled: { via: 'ep-cloud', deployment: 'D1' }, login: ['ep-local'] });
  w.endpoints['ep-local'].catalogue = 'cat-v3-revoked-cloud';
  c.advance(1);
  assert.equal(c.cat.version, 3);
  assert.equal(c.view().credentialed['ep-cloud'], 0);
  assert.equal('ep-cloud' in c.eps, false);
  const liar = mk({ login: ['ep-local'] });
  liar.w.endpoints['ep-cloud'].identity = { catalogue_version: 7 };
  liar.c.advance(1);
  assert.equal(liar.c.view().refused['ep-cloud'], 'catalogue_unproven');
  assert.equal(liar.c.cat.version, 1);
});

test('the client: a 429 waits Retry-After then posts the same attempt; a 401 waits for a session; neither goes to another instance', () => {
  const { c } = mk({ login: ['ep-local', 'ep-cloud', 'ep-proxy'] });
  c.advance(2);
  c.draft('d1', 'x');
  const r = c.send('a1', 'd1', ['throttled', 'ok']);
  assert.deepEqual([r.state, r.wait, r.retry_after], ['waiting', 'throttled', 10]);
  c.advance(9);
  assert.equal(c.persist.attempts.a1.state, 'waiting', 'not before Retry-After');
  c.advance(1);
  assert.equal(c.persist.attempts.a1.state, 'accepted', 'at Retry-After');
  const u = c.send('a2', 'd1', ['unauth', 'ok']);
  assert.deepEqual([u.state, u.wait], ['waiting', 'unauthenticated']);
  assert.equal(c.persist.sessions['ep-local'], undefined, 'the session record is dropped');
  assert.equal(c.persist.drafts.d1.text, 'x', 'the draft stays');
});

test('the client: a manual refresh asks an endpoint that is up; an accepted version keeps its digest, per form; equal versions cost no request', () => {
  const { c, w } = mk({ login: ['ep-local'] });
  c.eps['ep-local'].status = 'down';
  c.eps['ep-cloud'].status = 'up';
  w.endpoints['ep-cloud'].catalogue = 'cat-v2';
  w.endpoints['ep-local'].catalogue = 'cat-v2';
  assert.equal(c.forceRefresh().version, 2, 'the endpoint that is up is asked, not the first one');
  w.endpoints['ep-cloud'].catalogue = 'cat-v2-rtt';
  assert.equal(c.forceRefresh().error, 'version_conflict', 'a second document of the same version and form is refused');
  w.endpoints['ep-cloud'].catalogue = 'cat-v2';
  assert.equal(c.forceRefresh().error, null);
  const other = mk({ login: ['ep-local'] });
  other.c.eps['ep-local'].status = 'up';
  other.w.endpoints['ep-local'].catalogue = 'cat-v2';
  assert.equal(other.c.forceRefresh().version, 2, 'the signed-in refresh is given the full form');
  other.c.persist.sessions = {};
  assert.equal(other.c.forceRefresh().error, null, 'the public form of the same version is another form, not a conflict');
  const calm = mk({ login: ['ep-local', 'ep-cloud', 'ep-proxy'] });
  let fetched = 0;
  const serve = calm.w.serve.bind(calm.w);
  calm.w.serve = (ep, from, req) => { if (req.op === 'catalogue') fetched++; return serve(ep, from, req); };
  calm.c.advance(60);
  assert.equal(fetched, 0, 'an endpoint that names the version already held is not asked for it');
});

test('the client: an endpoint that is up stays up through repeated 429s, one that is not up is not brought up by one', () => {
  const { c, w } = mk({ login: ['ep-local'] });
  c.advance(2);
  assert.equal(c.eps['ep-local'].status, 'up');
  const real = w.identity.bind(w);
  w.identity = (ep, ...rest) => (ep === 'ep-local' ? { err: 'throttled', retry_after: 1 } : real(ep, ...rest));
  c.advance(40);
  assert.equal(c.eps['ep-local'].status, 'up', 'no failure is counted');
  assert.equal(c.eps['ep-local'].fails, 0);
  c.advance(10);
  assert.equal(c.eps['ep-local'].status, 'down', 'but only for the down window: 45 seconds without a proven answer');
  assert.equal(c.eps['ep-local'].fails, 0, 'counted down, not as failed probes');
  const cold = mk({ login: ['ep-local'] });
  const real2 = cold.w.identity.bind(cold.w);
  cold.w.identity = (ep, ...rest) => (ep === 'ep-local' ? { err: 'throttled', retry_after: 1 } : real2(ep, ...rest));
  cold.c.advance(60);
  assert.equal(cold.c.eps['ep-local'].status, 'unknown', 'a 429 proves nothing');
  assert.equal(cold.c.eps['ep-local'].fails, 0);
});

// The real wire vectors (fixtures/wire.json): each check of checkWire is shown to refuse what it must.
const SESSION = '__Host-mecon_session';
const wireOf = () => JSON.parse(readFileSync('endpoint-discovery/v1/fixtures/wire.json', 'utf8'));
const vec = (w, id) => w.vectors.find((v) => v.id === id);
const ajvOf = () => {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  for (const f of ['catalogue', 'identity', 'grant']) ajv.compile(JSON.parse(readFileSync(`endpoint-discovery/v1/schemas/${f}.schema.json`, 'utf8')));
  return ajv;
};
const RULES = new Set(['wire-key', 'wire-signature', 'wire-pin', 'wire-grant', 'wire-exchange', 'wire-endpoint-session']);
const wireRefuses = (edit, re, why) => {
  const w = wireOf();
  edit(w);
  const r = checkWire(w, ajvOf(), RULES);
  assert.ok(r.messages.length > 0 && re.test(r.messages.join('\n')), `${why}: ${r.messages.join(' | ')}`);
};

test('the wire vectors are real: every signature verifies with node:crypto over the stated bytes, with the exact lengths', () => {
  const w = wireOf();
  const r = checkWire(w, ajvOf(), RULES);
  assert.deepEqual(r.messages, []);
  assert.deepEqual([...r.cited].sort(), [...RULES].sort(), 'every wire rule is cited');
  assert.equal(w.vectors.length, 12);
  for (const v of w.vectors.filter((x) => x.kind === 'signed_document')) {
    assert.equal(v.signature.length, 86);
    assert.equal(v.public_key.length, 43);
    assert.equal(verifyText(v.public_key, v.jcs, v.signature), true, v.id);
    assert.equal(v.jcs, jcsOf(v.document), v.id);
    assert.ok(!v.jcs.includes(' ') || /"(host|nonce|user|jti|title)/.test(v.jcs), 'no white space between tokens');
  }
  // Independent of the vectors file: the seed, the key and the signature are what the rule says.
  assert.equal(seedOf('genesis').toString('hex'), sha('mecon-test-seed:genesis'));
  assert.equal(publicKeyOf('genesis'), vec(w, 'w-01').keys[0].public_key);
  assert.equal(signText('genesis', 'x'), signText('genesis', 'x'), 'Ed25519 is deterministic');
  assert.equal(verifyText(publicKeyOf('genesis'), 'x', signText('genesis', 'x')), true);
  assert.equal(verifyText(publicKeyOf('root-2'), 'x', signText('genesis', 'x')), false);
  assert.equal(verifyText(publicKeyOf('genesis'), 'x', signText('genesis', 'y')), false);
  assert.equal(verifyText(publicKeyOf('genesis'), 'x', `${signText('genesis', 'x')}=`), false, 'a padded signature is refused');
  assert.equal(verifyText(publicKeyOf('genesis').slice(1), 'x', signText('genesis', 'x')), false, 'a short key is refused, not thrown at');
  assert.equal(verifyText(publicKeyOf('genesis'), 'x', signText('genesis', 'x').slice(1)), false, 'a short signature is refused');
  assert.equal(verifyText(publicKeyOf('genesis'), 'x', undefined), false);
  assert.equal(pinOfSpki(spkiOf('leaf-lan')), vec(w, 'w-07').pin);
  assert.equal(vec(w, 'w-01').deployment_id, deploymentIdOf(publicKeyOf('genesis')));
});

test('the validator refuses a wire vector whose signature, bytes, key, pin or shape is wrong', () => {
  const redo = (v) => { v.document.signature = v.signature; return v; };
  wireRefuses((w) => { const v = vec(w, 'w-05'); v.document.nonce = 'n2-tampered'; v.jcs = jcsOf(v.document); }, /does not verify/, 'a changed document with matching bytes');
  wireRefuses((w) => { const v = vec(w, 'w-05'); v.signature = vec(w, 'w-06').signature; redo(v); }, /does not verify/, 'another signature of the right shape');
  wireRefuses((w) => { const v = vec(w, 'w-05'); v.jcs = `${v.jcs} `; }, /not the canonical form/, 'bytes that are not the canonical form');
  wireRefuses((w) => { const v = vec(w, 'w-05'); v.signature = v.signature.slice(0, 85); redo(v); }, /86 base64url/, 'a short signature');
  wireRefuses((w) => { const v = vec(w, 'w-05'); v.signature = `${v.signature.slice(0, 84)}==`; redo(v); }, /86 base64url/, 'a padded signature');
  wireRefuses((w) => { const v = vec(w, 'w-05'); v.document.signature = vec(w, 'w-06').signature; }, /another signature than the vector/, 'a document with another signature');
  wireRefuses((w) => { const v = vec(w, 'w-05'); v.public_key = publicKeyOf('genesis'); }, /not the key of/, 'a public key that is not the signer\'s');
  wireRefuses((w) => { const v = vec(w, 'w-05'); v.signed_by = 'instance-local'; v.public_key = publicKeyOf('instance-local'); v.signature = signText('instance-local', v.jcs); redo(v); }, /full catalogue lists/, 'an identity answer signed by the wrong instance key');
  wireRefuses((w) => { const v = vec(w, 'w-03'); v.document.deployment_id = `dep_${'0'.repeat(32)}`; v.jcs = jcsOf(v.document); v.signature = signText(v.signed_by, v.jcs); redo(v); }, /not the hash of its genesis key/, 'a catalogue with a Deployment id that is not the genesis hash');
  wireRefuses((w) => { const v = vec(w, 'w-02'); v.signed_by = 'root-2'; v.public_key = publicKeyOf('root-2'); v.signature = signText('root-2', v.jcs); redo(v); }, /key it leaves/, 'a link signed by the wrong key');
  wireRefuses((w) => { const v = vec(w, 'w-03'); v.document.root_chain[0].signature = vec(w, 'w-06').signature; v.jcs = jcsOf(v.document); v.signature = signText(v.signed_by, v.jcs); redo(v); }, /link of the root chain/, 'a chain link that is no vector');
  wireRefuses((w) => { const v = vec(w, 'w-04'); v.document.root_key = publicKeyOf('genesis'); v.jcs = jcsOf(v.document); v.signature = signText(v.signed_by, v.jcs); redo(v); }, /root key/, 'a catalogue not signed by its root key');
  wireRefuses((w) => { vec(w, 'w-01').keys[0].seed_hex = '0'.repeat(64); }, /seed/, 'a wrong seed');
  wireRefuses((w) => { vec(w, 'w-01').keys[0].public_key = publicKeyOf('root-2'); }, /Ed25519 public key of its seed/, 'a wrong public key');
  wireRefuses((w) => { vec(w, 'w-01').keys[1].public_key = publicKeyOf('root-2').slice(1); }, /43 base64url/, 'a short public key');
  wireRefuses((w) => { vec(w, 'w-01').deployment_id = `dep_${'1'.repeat(32)}`; }, /not derived from the genesis key/, 'a wrong Deployment id');
  wireRefuses((w) => { const v = vec(w, 'w-05'); v.document.id_scope = 'global'; v.jcs = jcsOf(v.document); v.signature = signText(v.signed_by, v.jcs); redo(v); }, /does not match its schema/, 'a signed document of another shape');
  wireRefuses((w) => { vec(w, 'w-06').document.deployment_id = `dep_${'1'.repeat(32)}`; const v = vec(w, 'w-06'); v.jcs = jcsOf(v.document); v.signature = signText(v.signed_by, v.jcs); redo(v); }, /another Deployment than the keys/, 'a grant of another Deployment');
  wireRefuses((w) => { vec(w, 'w-07').pin = pinOfSpki(Buffer.from('x')); }, /not the SHA-256/, 'a pin that is not the hash');
  wireRefuses((w) => { vec(w, 'w-07').pin = `${vec(w, 'w-07').pin}=`; }, /43 base64url/, 'a padded pin');
  wireRefuses((w) => { vec(w, 'w-07').pin = vec(w, 'w-07').pin.slice(1); }, /43 base64url/, 'a short pin');
  wireRefuses((w) => { vec(w, 'w-07').scalar_label = 'other'; }, /stated scalar/, 'a pin of another key');
  wireRefuses((w) => { vec(w, 'w-07').spki_der_base64 = Buffer.from('not a key').toString('base64'); }, /P-256/, 'a DER that is no P-256 key');
  wireRefuses((w) => { vec(w, 'w-07').pinned_in = 'w-04'; }, /does not list it/, 'a catalogue that does not list the pin');
  wireRefuses((w) => { vec(w, 'w-08').request.cookies = []; }, /lacks the session cookie/, 'a grant request with no cookie');
  wireRefuses((w) => { vec(w, 'w-08').request.headers = ['Origin']; }, /lacks the session cookie, the CSRF token/, 'a grant request with no CSRF token');
  wireRefuses((w) => { vec(w, 'w-08').request.headers = ['X-CSRF-Token']; }, /lacks the session cookie, the CSRF token or the Origin/, 'a grant request with no Origin');
  wireRefuses((w) => { vec(w, 'w-08').request.body = { audience: 'C1' }; }, /grant request schema/, 'a grant request body of another shape');
  wireRefuses((w) => { vec(w, 'w-08').request.body = { audience_instance_id: 'L1' }; }, /not for the audience/, 'a grant for another audience');
  wireRefuses((w) => { vec(w, 'w-08').answer.status = 201; }, /not 200/, 'a grant answer of another status');
  wireRefuses((w) => { vec(w, 'w-08').answer.body_from = 'w-05'; }, /not a grant document/, 'a grant answer that is an identity answer');
  wireRefuses((w) => { vec(w, 'w-09').request.path = '/api/endpoints/v1/exchanges'; }, /not the exchange route/, 'another exchange route');
  wireRefuses((w) => { vec(w, 'w-08').request.path = '/api/endpoints/v1/grant'; }, /not the grant route/, 'another route');
  wireRefuses((w) => { vec(w, 'w-09').request.cookies = [SESSION]; }, /no cookie and no CSRF/, 'an exchange with a cookie');
  wireRefuses((w) => { vec(w, 'w-09').request.headers.push('Cookie'); }, /no cookie and no CSRF/, 'an exchange with a Cookie header');
  wireRefuses((w) => { vec(w, 'w-09').request.headers.push('X-CSRF-Token'); }, /no cookie and no CSRF/, 'an exchange with a CSRF token');
  wireRefuses((w) => { vec(w, 'w-09').request.headers = ['Content-Type']; }, /Origin/, 'an exchange with no Origin');
  wireRefuses((w) => { vec(w, 'w-09').request.body = { grant: { aud: 'C1' } }; }, /exchange request schema/, 'an exchange body that is no grant');
  wireRefuses((w) => { vec(w, 'w-09').answer.status = 204; }, /not 200/, 'an exchange answer of another status');
  wireRefuses((w) => { vec(w, 'w-09').answer.set_cookie.attributes = ['Secure', 'Path=/']; }, /attributes of a Reader API sign-in/, 'a cookie without HttpOnly and SameSite');
  wireRefuses((w) => { vec(w, 'w-09').answer.set_cookie.domain = 'example.org'; }, /attributes of a Reader API sign-in/, 'a cookie with a Domain');
  wireRefuses((w) => { vec(w, 'w-09').answer.set_cookie.name = 'session'; }, /attributes of a Reader API sign-in/, 'another cookie name');
  wireRefuses((w) => { vec(w, 'w-09').answer.body = { expires: '1800043200' }; }, /exchange answer schema/, 'an expiry as text');
  wireRefuses((w) => { vec(w, 'w-09').answer.body = { expires: vec(w, 'w-09').request.body.grant.session_exp + 1 }; }, /outlives/, 'an exchanged session that outlives its source');
  wireRefuses((w) => { vec(w, 'w-10').request.cookies = []; }, /session check needs the cookie/, 'a session check with no cookie');
  wireRefuses((w) => { vec(w, 'w-10').answer.status = 204; }, /session check needs the cookie/, 'a session check answering 204');
  wireRefuses((w) => { vec(w, 'w-10').answer.body_has = []; }, /csrf_token/, 'a session check answer with no CSRF token');
  wireRefuses((w) => { vec(w, 'w-11').request.headers = ['Origin']; }, /sign-out needs/, 'a sign-out with no CSRF token');
  wireRefuses((w) => { vec(w, 'w-11').request.headers = ['X-CSRF-Token']; }, /sign-out needs/, 'a sign-out with no Origin');
  wireRefuses((w) => { vec(w, 'w-11').request.cookies = []; }, /sign-out needs/, 'a sign-out with no cookie');
  wireRefuses((w) => { vec(w, 'w-11').answer.status = 200; }, /204 or 401/, 'a sign-out answering 200');
  wireRefuses((w) => { vec(w, 'w-12').answer.status = 204; }, /both 204 and 401/, 'a sign-out shown only with 204');
  wireRefuses((w) => { vec(w, 'w-12').request.path = '/api/reader/v1/logoff'; }, /unknown route/, 'an unknown route');
  wireRefuses((w) => { vec(w, 'w-12').kind = 'other'; }, /unknown kind/, 'an unknown kind');
  wireRefuses((w) => { vec(w, 'w-12').rule = 'wire-zz'; }, /rule that does not exist/, 'a vector citing no rule');
  wireRefuses((w) => { vec(w, 'w-12').id = 'w-11'; }, /id repeats/, 'a repeated id');
});

test('the validator refuses a wire file, a profile or an example that differs from the signature, pin and exchange texts', () => {
  refuses((r, w) => { const x = r('fixtures/wire.json'); x.synthetic = false; w('fixtures/wire.json', x); }, /wire.json: contract or synthetic flag/, 'a wire file not marked synthetic');
  refuses((r, w) => { const x = r('fixtures/wire.json'); x.contract = 'mecon-endpoint-discovery/9.9.9'; w('fixtures/wire.json', x); }, /wire.json: contract or synthetic flag/, 'a wire file of another version');
  refuses((r, w) => { const x = r('fixtures/wire.json'); x.vectors = x.vectors.filter((v) => v.rule !== 'wire-pin'); w('fixtures/wire.json', x); }, /no case exercises the rule wire-pin/, 'a wire rule no vector cites');
  refuses((r, w) => { const x = r('fixtures/wire.json'); x.vectors[0].id = 'x-1'; w('fixtures/wire.json', x); }, /wire example/, 'a vector id of another form');
  refuses((r, w) => { const x = r('fixtures/wire.json'); x.vectors[1].document.host = 'www.realsite.com'; w('fixtures/wire.json', x); }, /not reserved: www.realsite.com/, 'a real host in the wire file');
  refuses((r, w, dir) => { writeFileSync(join(dir, 'README.md'), readFileSync(join(dir, 'README.md'), 'utf8').split('fixtures/wire.json').join('fixtures/w.json')); void r; void w; }, /does not reference fixtures\/wire.json/, 'a README that omits the wire file');
  refuses((r, w) => { const p = r('profile.json'); p.wire.signature.pattern = '^[A-Za-z0-9_-]{88}$'; w('profile.json', p); }, /wire patterns differ/, 'a signature pattern that differs from the reference');
  refuses((r, w) => { const p = r('profile.json'); p.wire.pin.pattern = '^[A-Za-z0-9_-]{44}$'; w('profile.json', p); }, /wire patterns differ/, 'a pin pattern that differs from the reference');
  refuses((r, w) => { const p = r('profile.json'); p.wire.public_key.pattern = '^[A-Za-z0-9_-]{44}$'; w('profile.json', p); }, /wire patterns differ/, 'a key pattern that differs from the reference');
  for (const k of ['catalogue_short_signature', 'catalogue_padded_signature', 'catalogue_old_chain_signature', 'catalogue_short_pin', 'catalogue_padded_pin']) {
    refuses((r, w) => { const x = r('fixtures/examples.json'); x.invalid[k] = x.catalogue; w('fixtures/examples.json', x); }, /should be refused/, `${k} that passes`);
  }
  refuses((r, w) => { const x = r('fixtures/examples.json'); x.invalid.identity_hex_signature = x.identity; w('fixtures/examples.json', x); }, /should be refused/, 'an identity answer with the old signature text that passes');
  refuses((r, w) => { const x = r('fixtures/examples.json'); x.invalid.grant_short_signature = x.grant_documents.grant; w('fixtures/examples.json', x); }, /should be refused/, 'a grant with a short signature that passes');
  refuses((r, w) => { const x = r('fixtures/examples.json'); x.invalid.exchange_answer_text_expires = x.grant_documents.exchange_answer; w('fixtures/examples.json', x); }, /should be refused/, 'an exchange answer with text expiry that passes');
  refuses((r, w) => { const x = r('fixtures/examples.json'); x.invalid.exchange_answer_with_session = x.grant_documents.exchange_answer; w('fixtures/examples.json', x); }, /should be refused/, 'an exchange answer that carries a session that passes');
  refuses((r, w) => { const x = r('fixtures/examples.json'); x.grant_documents.exchange_answer = { expires: 'soon' }; w('fixtures/examples.json', x); }, /should pass/, 'a golden exchange answer that fails');
  refuses((r, w) => { const x = r('fixtures/examples.json'); x.catalogue.signature = x.catalogue.signature.slice(1); w('fixtures/examples.json', x); }, /should pass/, 'a golden catalogue with a short signature');
});

test('the catalogue check: a given Deployment id is bound by the origin or the pinned pair, never by the catalogue alone', () => {
  const GIVEN = world.catalogues['cat-g1'].body.deployment_id;
  const inv = { deployment_id: GIVEN };
  const own = { pinned: null, invitation: inv, now: 100, source: 'own_origin' };
  const other = { ...own, source: 'other' };
  assert.notEqual(deploymentIdOf(pub('key-d3-root')), GIVEN, 'a given id is not the hash of its genesis key');
  assert.deepEqual(checkCatalogue(cat('cat-g1'), own), { ok: true }, 'from the own origin');
  assert.equal(checkCatalogue(cat('cat-g1'), other).reason, 'given_id_unpinned', 'from any other source');
  assert.equal(checkCatalogue(cat('cat-g1'), { pinned: null, invitation: inv, now: 100 }).reason, 'given_id_unpinned', 'with no source stated');
  assert.equal(checkCatalogue(cat('cat-g-other-id'), own).reason, 'deployment_mismatch', 'the invitation still names the Deployment');
  // Derived stays as before, whether the form is absent, explicit or forged.
  assert.deepEqual(checkCatalogue(cat('cat-d1-explicit'), enrolCtx), { ok: true });
  assert.equal(checkCatalogue(cat('cat-forged-id-explicit'), enrolCtx).reason, 'genesis_mismatch');
  assert.equal(checkCatalogue(cat('cat-g-unlabelled'), { ...own, source: 'own_origin' }).reason, 'genesis_mismatch', 'a given id the catalogue does not call given is a forged derived one');
  assert.equal(checkCatalogue(cat('cat-id-form-unknown'), enrolCtx).reason, 'unknown_id_form');
  // Once pinned, the pair must be exactly the same.
  const pin = { deployment_id: GIVEN, genesis_key: pub('key-d3-root'), id_form: 'given', root_key: pub('key-d3-root'), version: 1 };
  const held = { pinned: pin, now: 100 };
  assert.deepEqual(checkCatalogue(cat('cat-g2'), held), { ok: true });
  assert.equal(checkCatalogue(cat('cat-g-other-id'), held).reason, 'pinned_pair_mismatch');
  assert.equal(checkCatalogue(cat('cat-g-other-genesis'), held).reason, 'pinned_pair_mismatch');
  assert.equal(checkCatalogue(cat('cat-g-labelled-derived'), held).reason, 'pinned_pair_mismatch');
  assert.equal(checkCatalogue(cat('cat-forged-id-given'), { pinned, now: 100 }).reason, 'pinned_pair_mismatch', 'a given claim on a derived pin');
  assert.equal(checkCatalogue(cat('cat-foreign'), held).reason, 'pinned_pair_mismatch', 'another Deployment against a given pin');
  assert.equal(checkCatalogue(cat('cat-foreign'), { pinned, now: 100 }).reason, 'deployment_mismatch', 'a derived pin keeps its reason');
});

test('the validator refuses a world whose given Deployment id is the hash of its genesis key, and a derived one that is not', () => {
  refuses((r, w) => { const f = r('fixtures/world.json'); f.catalogues['cat-g1'].body.deployment_id = deploymentIdOf(pub('key-d3-root')); w('fixtures/world.json', f); }, /has a given deployment id that is its genesis key's/, 'a given id that is derived');
  refuses((r, w) => { const f = r('fixtures/world.json'); f.catalogues['cat-v1'].body.deployment_id_form = 'given'; w('fixtures/world.json', f); }, /has a given deployment id that is its genesis key's/, 'a derived id called given');
  refuses((r, w) => { const f = r('fixtures/world.json'); f.catalogues['cat-v2'].body.deployment_id = `dep_${'3'.repeat(32)}`; w('fixtures/world.json', f); }, /has a derived deployment id that is not its genesis key's/, 'a derived id that is not the hash');
  refuses((r, w) => { const f = r('fixtures/world.json'); f.catalogues['cat-forged-id-explicit'].body.deployment_id = deploymentIdOf(pub('key-d2-root')); w('fixtures/world.json', f); }, /should be a forged id and is not/, 'a forged id that is not forged');
});
