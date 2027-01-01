// Validates the Reader endpoint discovery and failover contract (contracts/endpoint-discovery/v1): the profile against
// its schema and the reference's parameters, the schemas against golden and negative examples, the world fixture, the
// case files against their schema, and a replay of every case against the fake client and fake Deployment of
// endpoint-discovery-reference.mjs. A case that could pass without proving anything is refused: a step with no
// expectation, a case that does not end on an assertion, a refusal with no later control step that shows the same thing
// accepted once it is right, a case citing no rule or a rule that does not exist. Every rule and every refusal reason of
// the profile must be asserted by a case. Called from validate.mjs.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { parse } from 'yaml';
import { FakeWorld, FakeClient, PARAMS, ROUTES, SIGNATURE_PATTERN, PIN_PATTERN, KIND_RANK, WEB_KINDS, DEFINITE_REFUSALS, CONTRACT_VERSION, INVITATION, parseInvitation, typedUrl, scanQr, qrPayload, sign, pub, signCatalogue, deploymentIdOf } from './endpoint-discovery-reference.mjs';
import { subset } from './validate-broker.mjs';
import { MAJOR_ONLY, majorOf } from './validate-common.mjs';
import { SEED_PREFIX, publicKeyOf, jcsOf, verifyText, spkiOf, isP256Spki } from './endpoint-discovery-wire.mjs';
import { createHash } from 'node:crypto';

const ACTION_ONLY = new Set(['advance', 'jump', 'advance_until', 'swap_pin', 'net', 'instance', 'roam', 'lossy', 'serve_identity', 'clear_identity', 'serve_catalogue', 'disable_user', 'converge', 'partition', 'heal', 'draft', 'emit', 'restart_client', 'login_silent']);

/** A grant as a Backend of the world would sign it, for the cases that present one by hand. */
function craftGrant(world, g) {
  const inst = world.instances[g.from] ?? { deployment: 'D1', key: g.key };
  const body = { iss: g.from, aud: g.aud, user: g.user ?? 'u1', jti: g.jti, exp: world.now + (g.ttl_s ?? 60), session_exp: world.now + 3600, deployment_id: world.deploymentIdOf(g.deployment ?? inst.deployment) };
  const doc = { ...body, signature: sign(g.key ?? inst.key, body) };
  if (g.tamper === 'aud') doc.aud = 'L1';
  return doc;
}

/** The text of an invitation step: its url, extended with an unknown field to exactly pad_to characters when that is given. */
const padded = (st) => (st.pad_to ? `${st.url}&x=${'a'.repeat(Math.max(0, st.pad_to - st.url.length - 3))}` : st.url);

/** Replays one case; returns a list of mismatch messages. */
export function replayCase(c, spec) {
  const errors = [];
  const s = JSON.parse(JSON.stringify(spec));
  for (const [i, scope] of Object.entries(c.setup.id_scope ?? {})) s.instances[i].id_scope = scope;
  if (c.setup.default_catalogue) s.default_catalogue = c.setup.default_catalogue;
  const world = new FakeWorld(s);
  for (const [ep, name] of Object.entries(c.setup.catalogue_at ?? {})) world.endpoints[ep].catalogue = name;
  const client = new FakeClient(c.setup, world, s);
  if (c.setup.enrolled) for (const ep of c.setup.login ?? []) client.signIn(ep);
  const at = (i, s0) => `${c.id} step ${i + 1} (${s0.do})`;
  c.steps.forEach((st, i) => {
    let r;
    switch (st.do) {
      case 'enrol': r = client.enrol({ via: st.via, deployment: st.deployment, invitation_genesis: st.invitation_genesis }); break;
      case 'advance': client.advance(st.s); r = client.view(); break;
      case 'advance_until': r = client.advanceUntil(st.active, st.max_s ?? 2000); break;
      case 'request': r = client.request(st.endpoint, st.path); break;
      case 'jump': client.jump(st.s); r = client.view(); break;
      case 'net': world.endpoints[st.target].mode = st.mode; r = {}; break;
      case 'instance': {
        const inst = world.instances[st.instance];
        inst.up = st.state === 'up';
        if (st.lose_sessions) inst.sessions.clear();
        inst.csrfGen += st.state === 'up' ? 1 : 0;
        r = {}; break;
      }
      case 'roam': client.roam(st.reach); r = {}; break;
      case 'lossy': world.endpoints[st.target].loss = st.pattern; r = {}; break;
      case 'serve_identity': world.endpoints[st.endpoint].identity = st.as; r = {}; break;
      case 'clear_identity': world.endpoints[st.endpoint].identity = null; r = {}; break;
      case 'serve_catalogue': world.endpoints[st.endpoint].catalogue = st.catalogue; r = {}; break;
      case 'identity_requests': {
        let answered = 0; let throttled = 0; let retry = 0;
        for (let k = 0; k < st.n; k++) { const x = world.identity(st.endpoint, `n${k}`, client.reach, st.source); if (x.err === 'throttled') { throttled++; retry = x.retry_after; } else if (!x.err) answered++; }
        r = { answered, throttled, ...(throttled ? { retry_after: retry } : {}) };
        break;
      }
      case 'fetch_catalogue': {
        const sid = st.signed_in ? client.persist.sessions[st.endpoint]?.sid : undefined;
        const d = world.serve(st.endpoint, client.reach, { op: 'catalogue', sid, invitation: st.invitation }).doc;
        r = { form: d.form, endpoints: d.endpoints.map((e) => e.id).sort() };
        break;
      }
      case 'refresh_catalogue': r = client.forceRefresh(); break;
      case 'swap_pin': world.endpoints[st.endpoint].spki = st.spki; r = {}; break;
      case 'login': r = client.signIn(st.endpoint); break;
      case 'exchange': { const g = craftGrant(world, st.grant); const x = client.present(st.endpoint, g); r = x === true ? { accepted: true } : { accepted: false, refused: x }; break; }
      case 'disable_user': world.instances[st.instance].disabled.add(st.user); r = {}; break;
      case 'converge': world.converge(); r = {}; break;
      case 'partition': world.partitioned = true; r = {}; break;
      case 'heal': world.partitioned = false; world.converge(); r = {}; break;
      case 'logout': r = client.logout(); break;
      case 'draft': r = client.draft(st.id, st.text ?? 'text'); break;
      case 'send': r = client.send(st.attempt, st.draft, st.outcomes); break;
      case 'resolve': r = client.resolve(st.attempt, st.outcome); break;
      case 'recheck': r = client.recheck(st.attempt); break;
      case 'new_attempt': r = client.newAttempt(st.attempt, st.draft, st.replaces); break;
      case 'emit': world.instances[st.instance].events.push(st.event); r = {}; break;
      case 'restart_client': client.restart(); r = client.view(); break;
      case 'parse_invitation': r = parseInvitation(padded(st)); break;
      case 'scan_qr': r = scanQr(padded(st)); break;
      case 'qr_payload': r = { payload: qrPayload(st.url) }; break;
      case 'typed_url': r = typedUrl(padded(st)); break;
      case 'check': r = client.view(); break;
      default: errors.push(`${at(i, st)}: unknown step`); return;
    }
    if (!st.expect) {
      if (!ACTION_ONLY.has(st.do)) errors.push(`${at(i, st)}: a step that asserts nothing`);
      return;
    }
    if (!subset(st.expect, r)) errors.push(`${at(i, st)}: expected ${JSON.stringify(st.expect)}, got ${JSON.stringify(r)}`);
  });
  if (!c.steps[c.steps.length - 1].expect) errors.push(`${c.id}: the last step asserts nothing`);
  return errors;
}

const SESSION_COOKIE = '__Host-mecon_session';
const SESSION_COOKIE_ATTRIBUTES = ['Secure', 'HttpOnly', 'SameSite=Strict', 'Path=/'];
const WIRE_SCHEMA_ID = { catalogue: 'urn:mecon:endpoint-discovery:v1:catalogue', identity: 'urn:mecon:endpoint-discovery:v1:identity', grant: 'urn:mecon:endpoint-discovery:v1:grant' };

/**
 * Verifies the real wire vectors with node:crypto, each against its schema. `ajv` already holds the schemas of the
 * contract. Returns { messages, cited }: a message for each vector that does not hold, and the rules the vectors cite.
 */
export function checkWire(wire, ajv, ruleIds) {
  const messages = [];
  const cited = new Set();
  const bad = (v, m) => messages.push(`fixtures/wire.json ${v.id}: ${m}`);
  const byId = Object.fromEntries(wire.vectors.map((v) => [v.id, v]));
  const keysVector = wire.vectors.find((v) => v.kind === 'keys');
  const genesisKey = keysVector?.keys.find((k) => k.label === keysVector.deployment_genesis)?.public_key;
  const fullCatalogue = wire.vectors.find((v) => v.kind === 'signed_document' && v.schema === 'catalogue' && v.document.form === 'full');
  const schemaOf = (name) => ajv.getSchema(name === 'root_link' ? `${WIRE_SCHEMA_ID.catalogue}#/properties/root_chain/items` : name === 'grant' ? `${WIRE_SCHEMA_ID.grant}#/$defs/grant` : WIRE_SCHEMA_ID[name]);
  const grantPart = (ref) => ajv.getSchema(`${WIRE_SCHEMA_ID.grant}#${ref}`);
  const ids = new Set();
  for (const v of wire.vectors) {
    if (ids.has(v.id)) bad(v, 'id repeats');
    ids.add(v.id);
    if (!ruleIds.has(v.rule)) bad(v, `cites a rule that does not exist: ${v.rule}`);
    cited.add(v.rule);
    if (v.kind === 'keys') {
      for (const k of v.keys) {
        if (k.seed_hex !== createHash('sha256').update(`${SEED_PREFIX}${k.label}`).digest('hex')) bad(v, `the seed of ${k.label} is not the SHA-256 of the seed text`);
        if (!/^[A-Za-z0-9_-]{43}$/.test(k.public_key)) bad(v, `the public key of ${k.label} is not 43 base64url characters`);
        if (k.public_key !== publicKeyOf(k.label)) bad(v, `the public key of ${k.label} is not the Ed25519 public key of its seed`);
      }
      if (v.deployment_id !== deploymentIdOf(genesisKey)) bad(v, 'the Deployment id is not derived from the genesis key');
    } else if (v.kind === 'signed_document') {
      const sig = v.document.signature;
      if (!SIGNATURE_PATTERN.test(v.signature) || Buffer.from(v.signature, 'base64url').length !== 64) bad(v, 'the signature is not 86 base64url characters of 64 raw bytes');
      if (sig !== v.signature) bad(v, 'the document carries another signature than the vector');
      if (v.jcs !== jcsOf(v.document)) bad(v, 'the canonical bytes are not the canonical form of the document without its signature');
      if (v.public_key !== publicKeyOf(v.signed_by)) bad(v, `the public key is not the key of ${v.signed_by}`);
      if (!verifyText(v.public_key, v.jcs, v.signature)) bad(v, 'the signature does not verify over the canonical bytes with the public key');
      const check = schemaOf(v.schema);
      if (!check(v.document)) bad(v, `the document does not match its schema: ${JSON.stringify(check.errors)}`);
      const d = v.document;
      if (v.schema === 'root_link' && d.from !== v.public_key) bad(v, 'the link is not signed by the key it leaves');
      if (v.schema === 'catalogue') {
        if (d.root_key !== v.public_key) bad(v, 'the catalogue is not signed by its root key');
        if (d.genesis_key !== genesisKey || d.deployment_id !== deploymentIdOf(d.genesis_key)) bad(v, 'the catalogue names a Deployment id that is not the hash of its genesis key');
        for (const l of d.root_chain) {
          const link = wire.vectors.find((x) => x.schema === 'root_link' && x.document.signature === l.signature);
          if (!link || link.jcs !== jcsOf(l)) bad(v, 'a link of the root chain is not a vector of its own');
        }
      } else if (v.schema === 'identity' || v.schema === 'grant') {
        const inst = v.schema === 'identity' ? d.instance_id : d.iss;
        const listed = fullCatalogue?.document.endpoints.find((e) => e.instance_id === inst)?.instance_key;
        if (listed !== v.public_key) bad(v, 'the signing key is not the one the full catalogue lists for the instance');
        if (d.deployment_id !== keysVector?.deployment_id) bad(v, 'the document names another Deployment than the keys vector');
      }
    } else if (v.kind === 'pin') {
      const der = Buffer.from(v.spki_der_base64, 'base64');
      if (!isP256Spki(der)) bad(v, 'the DER is not the SubjectPublicKeyInfo of a P-256 key');
      if (!der.equals(spkiOf(v.scalar_label))) bad(v, 'the DER is not the key of the stated scalar');
      if (!PIN_PATTERN.test(v.pin)) bad(v, 'the pin is not 43 base64url characters');
      if (v.pin !== createHash('sha256').update(der).digest('base64url')) bad(v, 'the pin is not the SHA-256 of the DER SubjectPublicKeyInfo');
      const pinned = byId[v.pinned_in]?.document.endpoints.some((e) => e.tls?.pins?.includes(v.pin));
      if (!pinned) bad(v, 'the catalogue the pin is said to be in does not list it');
    } else if (v.kind === 'exchange_shape') {
      const { request: rq, answer: an } = v;
      const names = (rq.headers ?? []).map((h) => h.toLowerCase());
      if (v.rule === 'wire-grant') {
        if (rq.method !== 'POST' || rq.path !== '/api/endpoints/v1/grants') bad(v, 'not the grant route');
        if (!rq.cookies.includes(SESSION_COOKIE) || !names.includes('x-csrf-token') || !names.includes('origin')) bad(v, 'the grant request lacks the session cookie, the CSRF token or the Origin');
        if (!grantPart('/properties/grant_request')(rq.body)) bad(v, 'the request body does not match the grant request schema');
        if (an.status !== 200) bad(v, 'the grant answer is not 200');
        const g = byId[an.body_from];
        if (!g || !grantPart('/$defs/grant')(g.document)) bad(v, 'the answer is not a grant document');
        else if (g.document.aud !== rq.body.audience_instance_id) bad(v, 'the grant is not for the audience asked for');
      } else if (v.rule === 'wire-exchange') {
        if (rq.method !== 'POST' || rq.path !== '/api/endpoints/v1/exchange') bad(v, 'not the exchange route');
        if (rq.cookies.length || names.includes('x-csrf-token') || names.includes('cookie') || !names.includes('origin')) bad(v, 'the exchange request must carry an Origin and no cookie and no CSRF token');
        if (!grantPart('/properties/exchange_request')(rq.body)) bad(v, 'the request body does not match the exchange request schema');
        if (an.status !== 200) bad(v, 'the exchange answer is not 200');
        if (an.set_cookie?.name !== SESSION_COOKIE || JSON.stringify([...(an.set_cookie?.attributes ?? [])].sort()) !== JSON.stringify([...SESSION_COOKIE_ATTRIBUTES].sort()) || an.set_cookie?.domain !== 'absent') bad(v, 'the cookie is not the session cookie with the attributes of a Reader API sign-in');
        if (!grantPart('/$defs/exchange_answer')(an.body)) bad(v, 'the answer body does not match the exchange answer schema');
        else if (an.body.expires > rq.body.grant.session_exp) bad(v, 'the exchanged session outlives the session the grant came from');
      } else if (v.rule === 'wire-endpoint-session') {
        const route = `${rq.method} ${rq.path}`;
        if (route === 'GET /api/reader/v1/session') {
          if (!rq.cookies.includes(SESSION_COOKIE) || an.status !== 200 || !an.body_has?.includes('csrf_token')) bad(v, 'the session check needs the cookie and answers 200 with csrf_token');
        } else if (route === 'POST /api/reader/v1/logout') {
          if (!rq.cookies.includes(SESSION_COOKIE) || !names.includes('x-csrf-token') || !names.includes('origin')) bad(v, 'the sign-out needs the cookie, the CSRF token and the Origin');
          if (![204, 401].includes(an.status)) bad(v, 'the sign-out answers 204 or 401');
        } else bad(v, `an unknown route: ${route}`);
      }
    } else bad(v, `an unknown kind: ${v.kind}`);
  }
  const statuses = wire.vectors.filter((v) => v.rule === 'wire-endpoint-session' && v.request.method === 'POST').map((v) => v.answer.status).sort();
  if (JSON.stringify(statuses) !== JSON.stringify([204, 401])) messages.push('fixtures/wire.json: the sign-out must be shown with both 204 and 401');
  return { messages, cited };
}

const HOST_OK = /(^|\.)(example\.org|example|test|invalid)$/;
const scan = (name, text, fail) => {
  if (/#\d+/.test(text)) fail(`${name}: contains an issue-style number reference`);
  for (const m of text.matchAll(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)+\b/gi)) {
    const h = m[0].toLowerCase();
    if (/^\d+(\.\d+)+$/.test(h) || /^[a-z0-9-]+\.(json|mjs|md|yaml|yml)$/.test(h)) continue;
    if (/\.(com|cloud|dk|net|org|io|lan|local|app|dev|eu|me|info|biz|co)$/.test(h) && !HOST_OK.test(h)) fail(`${name}: contains a host name that is not reserved: ${h}`);
  }
  for (const m of text.matchAll(/\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g)) {
    const [a, b, c] = [+m[1], +m[2], +m[3]];
    const doc = (a === 192 && b === 0 && c === 2) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113);
    const priv = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
    if (!doc && !priv) fail(`${name}: contains an address that is neither a documentation nor a private address: ${m[0]}`);
  }
  if (/Bearer (?!<token>)[A-Za-z0-9._~-]{8,}/.test(text)) fail(`${name}: contains a literal token`);
};

const isRefusal = (s) => {
  const e = s.expect ?? {};
  return e.accepted === false || typeof e.error === 'string' || typeof e.refused === 'string' || (e.refused && typeof e.refused === 'object' && Object.keys(e.refused).length > 0);
};

export function validateEndpointDiscovery(dir = 'endpoint-discovery/v1') {
  let checked = 0;
  let failures = 0;
  const fail = (m) => { failures++; console.error('FAIL', `endpoint-discovery/v1: ${m}`); };
  const ok = (m) => { checked++; console.log('ok  ', `endpoint-discovery/v1/${m}`); };
  const readJson = (p) => JSON.parse(readFileSync(join(dir, p), 'utf8'));
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);

  const profile = readJson('profile.json');
  if (!ajv.compile(readJson('profile.schema.json'))(profile)) { fail('profile.json does not match profile.schema.json'); return { checked, failures, cases: 0 }; }
  ok('profile.json');
  if (profile.version !== CONTRACT_VERSION) fail(`profile.json version ${profile.version} is not the reference's ${CONTRACT_VERSION}`);
  if (JSON.stringify(profile.parameters) !== JSON.stringify(PARAMS)) fail('profile.json parameters differ from the reference parameters');
  if (JSON.stringify(profile.client_routes) !== JSON.stringify(ROUTES)) fail('profile.json client_routes differ from the reference routes');
  if (JSON.stringify(profile.definite_refusals) !== JSON.stringify(DEFINITE_REFUSALS)) fail('profile.json definite_refusals differ from the reference');
  if (JSON.stringify(profile.invitation.refusals) !== JSON.stringify(INVITATION.refusals) || profile.invitation.max_length !== INVITATION.max_length || profile.invitation.token_header !== INVITATION.token_header || profile.invitation.format_version !== INVITATION.format_version || JSON.stringify(profile.invitation.fields) !== JSON.stringify(INVITATION.fields)) fail('profile.json invitation differs from the reference');
  if (JSON.stringify(profile.web_preference) !== JSON.stringify(WEB_KINDS)) fail('profile.json web_preference differs from the reference');
  if (JSON.stringify(profile.preference) !== JSON.stringify(Object.keys(KIND_RANK))) fail('profile.json preference differs from the reference order');
  for (const r of profile.routes) if (!profile.client_routes.some((p) => r.path.startsWith(p))) fail(`route ${r.id} is outside client_routes`);
  for (const key of ['reader_api', 'session_lookup', 'reader_core', 'proxy']) {
    const [name, ver] = profile.builds_on[key].split('/');
    const dirName = { reader_api: 'reader-api', session_lookup: 'session-lookup', reader_core: 'reader-core', proxy: 'proxy' }[key];
    const file = key === 'proxy' ? join('proxy/v1/contract.json') : join(dirName, 'v1/openapi.yaml');
    const text = readFileSync(file, 'utf8');
    // A contract of MAJOR_ONLY is pinned by major version (its draft number is read from its document), another by full version.
    const carried = MAJOR_ONLY.has(name) ? ver === majorOf(parse(text).info.version) : text.includes(ver);
    if (!carried || !name.startsWith('mecon-')) fail(`builds_on.${key} names ${profile.builds_on[key]}, which ${file} does not carry`);
  }
  if (profile.wire.signature.pattern !== SIGNATURE_PATTERN.source || profile.wire.pin.pattern !== PIN_PATTERN.source || profile.wire.public_key.pattern !== '^[A-Za-z0-9_-]{43}$') fail('profile.json wire patterns differ from the reference');
  ok('profile.json parameters, routes and the versions it builds on');

  const examples = readJson('fixtures/examples.json');
  const schemas = { catalogue: 'schemas/catalogue.schema.json', identity: 'schemas/identity.schema.json', grant: 'schemas/grant.schema.json', handoff: 'schemas/handoff.schema.json', invitation: 'schemas/invitation.schema.json', wire: 'schemas/wire.schema.json' };
  const v = Object.fromEntries(Object.entries(schemas).map(([k, f]) => [k, ajv.compile(readJson(f))]));
  const wire = readJson('fixtures/wire.json');
  const validations = [
    ['catalogue', examples.catalogue, true], ['identity', examples.identity, true], ['grant', examples.grant_documents, true], ['handoff', examples.handoff, true], ['invitation', examples.invitation, true],
    ['catalogue', examples.invalid.catalogue_http_origin, false], ['catalogue', examples.invalid.catalogue_origin_with_path, false], ['catalogue', examples.invalid.catalogue_unknown_kind, false],
    ['catalogue', examples.invalid.catalogue_pinned_without_pins, false], ['catalogue', examples.invalid.catalogue_nine_endpoints, false],
    ['invitation', examples.invalid.invitation_http_origin, false], ['invitation', examples.invalid.invitation_origin_with_path, false], ['invitation', examples.invalid.invitation_short_token, false],
    ['invitation', examples.invalid.invitation_padded_token, false], ['invitation', examples.invalid.invitation_without_token_field, false],
    ['invitation', examples.invalid.invitation_without_genesis_key_field, false], ['invitation', examples.invalid.invitation_short_genesis_key, false], ['invitation', examples.invalid.invitation_padded_genesis_key, false],
    ['identity', examples.invalid.identity_without_nonce, false], ['identity', examples.invalid.identity_bad_scope, false],
    ['grant', { ...examples.grant_documents, grant: examples.invalid.grant_without_audience, exchange_request: { grant: examples.invalid.grant_without_audience } }, false],
    ['catalogue', examples.invalid.catalogue_short_signature, false], ['catalogue', examples.invalid.catalogue_padded_signature, false], ['catalogue', examples.invalid.catalogue_old_chain_signature, false],
    ['catalogue', examples.invalid.catalogue_short_pin, false], ['catalogue', examples.invalid.catalogue_padded_pin, false], ['identity', examples.invalid.identity_hex_signature, false],
    ['grant', { ...examples.grant_documents, grant: examples.invalid.grant_short_signature, exchange_request: { grant: examples.invalid.grant_short_signature } }, false],
    ['grant', { ...examples.grant_documents, exchange_answer: examples.invalid.exchange_answer_text_expires }, false], ['grant', { ...examples.grant_documents, exchange_answer: examples.invalid.exchange_answer_with_session }, false],
    ['wire', wire, true],
    ['handoff', examples.invalid.handoff_with_a_credential, false], ['handoff', examples.invalid.handoff_bad_attempt_state, false],
  ];
  for (const [k, doc, want] of validations) if (v[k](doc) !== want) fail(`fixtures/examples.json: a ${k} example that should ${want ? 'pass' : 'be refused'} does not`);
  const world = readJson('fixtures/world.json');
  if (world.contract !== `mecon-endpoint-discovery/${profile.version}` || world.synthetic !== true) fail('fixtures/world.json: contract or synthetic flag');
  const golden = signCatalogue(world.catalogues['cat-v1']);
  if (JSON.stringify(golden) !== JSON.stringify(examples.catalogue)) fail('fixtures/examples.json: the catalogue is not what the reference signs for the world');
  for (const [name, c] of Object.entries(world.catalogues)) {
    if (c.body.deployment_id !== deploymentIdOf(pub(c.body.genesis_label))) {
      if (name !== 'cat-forged-id' && name !== 'cat-given-id') fail(`fixtures/world.json: catalogue ${name} has a deployment id that is not its genesis key's`);
    }
    for (const e of c.body.endpoints) if (e.origin.startsWith('https://') && !world.endpoints[e.id] && !/^ep-x\d$/.test(e.id)) fail(`fixtures/world.json: catalogue ${name} lists ${e.id}, which is not in the world`);
  }
  for (const [id, e] of Object.entries(world.endpoints)) if (!world.instances[e.instance]) fail(`fixtures/world.json: endpoint ${id} has an unknown instance`);
  ok('schemas, examples and fixtures/world.json');

  const readme = readFileSync(join(dir, 'README.md'), 'utf8');
  const caseFiles = readdirSync(join(dir, 'cases')).filter((f) => f.endsWith('.json') && f !== 'cases.schema.json').sort();
  const files = ['profile.json', 'profile.schema.json', ...Object.values(schemas), 'fixtures/world.json', 'fixtures/examples.json', 'fixtures/wire.json', 'cases/cases.schema.json', ...caseFiles.map((f) => `cases/${f}`)];
  for (const f of files) if (!readme.includes(f)) fail(`README.md does not reference ${f}`);
  if (!readme.includes(`Version \`${profile.version}\``)) fail('README.md does not state the profile version');
  for (const d of profile.decisions) {
    if (!readme.includes(d.decision)) fail(`README.md does not carry the decision ${d.id} verbatim`);
    for (const r of d.rules) if (!profile.rules.some((x) => x.id === r)) fail(`decision ${d.id} names a rule that does not exist: ${r}`);
  }
  for (const b of profile.browser_constraints) if (!readme.includes(b.id)) fail(`README.md does not list the browser constraint ${b.id}`);
  for (const [n, text] of [['README.md', readme], ['profile.json', JSON.stringify(profile)], ['fixtures/world.json', JSON.stringify(world)], ['fixtures/examples.json', JSON.stringify(examples)], ['fixtures/wire.json', JSON.stringify(wire)]]) scan(n, text, fail);
  ok('README.md references every file, open choice and browser constraint; no unreserved host name or address, issue number or token');

  const ruleIds = new Set(profile.rules.map((r) => r.id));
  const unverified = new Set(profile.rules.filter((r) => r.unverified).map((r) => r.id));
  if (ruleIds.size !== profile.rules.length) fail('profile.json: a rule id repeats');
  const caseSchema = ajv.compile(readJson('cases/cases.schema.json'));
  const cited = new Set();
  const seenIds = new Set();
  const asserted = { invitation: new Set(), waits: new Set(), catalogue: new Set(), identity: new Set(), grant: new Set(), route: new Set(), kinds: new Set(), states: new Set(), attempts: new Set() };
  const wired = checkWire(wire, ajv, ruleIds);
  for (const m of wired.messages) fail(m);
  for (const r of wired.cited) cited.add(r);
  if (wire.contract !== `mecon-endpoint-discovery/${profile.version}` || wire.synthetic !== true) fail('fixtures/wire.json: contract or synthetic flag');
  if (!wired.messages.length) ok(`fixtures/wire.json (${wire.vectors.length} vectors verified with node:crypto)`);
  let caseCount = 0;
  for (const f of caseFiles) {
    const doc = readJson(`cases/${f}`);
    const b0 = failures;
    scan(`cases/${f}`, JSON.stringify(doc), fail);
    if (!caseSchema(doc)) { fail(`cases/${f}: ${JSON.stringify(caseSchema.errors)}`); continue; }
    if (doc.contract !== `mecon-endpoint-discovery/${profile.version}`) fail(`cases/${f}: contract ${doc.contract} is not ${profile.version}`);
    for (const c of doc.cases) {
      caseCount++;
      if (seenIds.has(c.id)) fail(`${c.id}: id repeats`);
      seenIds.add(c.id);
      for (const r of c.rules) {
        if (!ruleIds.has(r)) fail(`${c.id} cites a rule that does not exist: ${r}`);
        if (unverified.has(r)) fail(`${c.id} cites ${r}, which is marked to verify and must have no case`);
        cited.add(r);
      }
      let replayed;
      try { replayed = replayCase(c, world); } catch (err) { replayed = [`${c.id}: the replay crashed: ${err.message}`]; }
      for (const m of replayed) fail(m);
      c.steps.forEach((s, i) => {
        const e = s.expect ?? {};
        if (s.do === 'enrol' || s.do === 'refresh_catalogue') { if (e.reason) asserted.catalogue.add(e.reason); if (e.error) asserted.catalogue.add(e.error); }
        if (s.do === 'exchange' && e.refused) asserted.grant.add(e.refused);
        if (['parse_invitation', 'scan_qr', 'typed_url'].includes(s.do) && e.reason) asserted.invitation.add(e.reason);
        if (s.do === 'request' && e.reason) asserted.route.add(e.reason);
        if (e.refused && typeof e.refused === 'object') for (const r of Object.values(e.refused)) asserted.identity.add(r);
        for (const sw of e.switches ?? []) asserted.kinds.add(sw.split(':')[0]);
        if (typeof e.state === 'string') { asserted.states.add(e.state); if (profile.attempt_states.includes(e.state)) asserted.attempts.add(e.state); }
        if (e.catalogue?.state) asserted.states.add(e.catalogue.state);
        for (const a of Object.values(e.attempts ?? {})) { if (a.state) asserted.attempts.add(a.state); if (a.wait) asserted.waits.add(a.wait); }
        if (s.do === 'send' && e.wait) asserted.waits.add(e.wait);
        if (s.control && !/"accepted":true|"up"|"error":null|"rechecked":true|"sent":true/.test(JSON.stringify(e))) fail(`${c.id} step ${i + 1}: a control step must assert an acceptance`);
      });
      // A refusal proves nothing unless the same thing is shown accepted when it is right: a control step, before or after.
      if (c.steps.some(isRefusal) && !c.steps.some((s) => s.control) && !c.control_exempt) fail(`${c.id}: a refusal with no control step that shows the same thing accepted (or a control_exempt reason)`);
      // A step that refuses an endpoint, where nothing had been sent to it yet, must show that no credential was sent.
      c.steps.forEach((s, i) => {
        if (s.do === 'advance' && s.expect?.refused && Object.keys(s.expect.refused).length && !('credentialed' in s.expect) && !/repeats an earlier answer/.test(c.title)) fail(`${c.id} step ${i + 1}: a refusal of an endpoint must also assert credentialed`);
      });
    }
    if (failures === b0) ok(`cases/${f} (${doc.cases.length} cases)`);
  }
  for (const r of ruleIds) if (!cited.has(r) && !unverified.has(r)) fail(`no case exercises the rule ${r}`);
  for (const r of profile.catalogue.refusals) if (!asserted.catalogue.has(r)) fail(`no case asserts the catalogue refusal ${r}`);
  for (const r of profile.identity.refusals) if (!asserted.identity.has(r)) fail(`no case asserts the identity refusal ${r}`);
  for (const r of profile.grant_refusals) if (!asserted.grant.has(r)) fail(`no case asserts the grant refusal ${r}`);
  for (const r of profile.invitation.refusals) if (!asserted.invitation.has(r)) fail(`no case asserts the invitation refusal ${r}`);
  for (const r of profile.route_refusals) if (!asserted.route.has(r)) fail(`no case asserts the route refusal ${r}`);
  for (const k of profile.switch_kinds) if (!asserted.kinds.has(k)) fail(`no case asserts a switch of kind ${k}`);
  for (const k of profile.client_states) if (!asserted.states.has(k)) fail(`no case asserts the client state ${k}`);
  for (const k of profile.wait_reasons) if (!asserted.waits.has(k)) fail(`no case asserts the wait reason ${k}`);
  for (const k of profile.attempt_states) if (!asserted.attempts.has(k)) fail(`no case asserts the attempt state ${k}`);
  for (const s of profile.catalogue.states) if (s !== 'none' && !asserted.states.has(s)) fail(`no case asserts the catalogue state ${s}`);
  ok(`every rule is cited and every refusal reason, switch kind and state is asserted (${caseCount} cases)`);
  return { checked, failures, cases: caseCount };
}

if (process.argv[1]?.endsWith('validate-endpoint-discovery.mjs')) {
  const r = validateEndpointDiscovery();
  console.log(`${r.checked} checks, ${r.failures} failures`);
  process.exit(r.failures ? 1 : 0);
}
