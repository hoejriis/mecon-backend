// Generates fixtures/wire.json: real Ed25519 and SPKI-pin test vectors, and the request and answer shapes of the wire details a native client needs. Run by gen-endpoint-discovery.mjs.
import { emit } from './common.mjs';
import { CONTRACT_VERSION, deploymentIdOf } from '../../endpoint-discovery-reference.mjs';
import { SEED_PREFIX, seedOf, publicKeyOf, jcsOf, signText, spkiOf, pinOfSpki } from '../../endpoint-discovery-wire.mjs';

const contract = `mecon-endpoint-discovery/${CONTRACT_VERSION}`;
const labels = ['genesis', 'root-2', 'instance-local', 'instance-cloud'];
const pubOf = Object.fromEntries(labels.map((l) => [l, publicKeyOf(l)]));
const dep = deploymentIdOf(pubOf.genesis);
const spki = spkiOf('leaf-lan');
const pin = pinOfSpki(spki);
const signed = (label, doc) => ({ signed_by: label, public_key: pubOf[label], jcs: jcsOf(doc), signature: signText(label, jcsOf(doc)) });
const withSig = (label, doc) => ({ ...doc, signature: signText(label, jcsOf(doc)) });

const link = withSig('genesis', { from: pubOf.genesis, to: pubOf['root-2'] });
const ep = (id, kind, inst, key, origin, tls = { mode: 'public_ca' }) => ({ id, kind, instance_id: inst, instance_key: pubOf[key], origin, tls });
const local = ep('ep-local', 'local', 'L1', 'instance-local', 'https://local.example.org');
const cloud = ep('ep-cloud', 'cloud', 'C1', 'instance-cloud', 'https://cloud.example.org');
const lan = ep('ep-lan', 'local', 'L1', 'instance-local', 'https://192.168.1.20:8443', { mode: 'pinned_spki', pins: [pin] });
const catBody = (form, endpoints) => ({ contract, deployment_id: dep, form, genesis_key: pubOf.genesis, root_key: pubOf['root-2'], root_chain: [link], version: 7, issued_at: 1800000000, expires_at: 1802592000, endpoints, revoked_instances: [] });
const fullCat = withSig('root-2', catBody('full', [local, cloud, lan]));
const publicCat = withSig('root-2', catBody('public', [local, cloud]));
const identity = withSig('instance-cloud', { contract, deployment_id: dep, instance_id: 'C1', host: 'cloud.example.org', nonce: 'n1-wire-vector', authz_age_s: 0, id_scope: 'deployment', catalogue_version: 7 });
const grant = withSig('instance-local', { iss: 'L1', aud: 'C1', user: 'u1', jti: 'L1-j1', exp: 1800000060, session_exp: 1800604800, deployment_id: dep });

const doc = (id, rule, title, schema, label, document) => ({ id, rule, kind: 'signed_document', title, schema, document, ...signed(label, document) });
const COOKIE = '__Host-mecon_session';
const vectors = [
  { id: 'w-01', rule: 'wire-key', kind: 'keys', title: 'Public key text and the Deployment id derived from the genesis key',
    keys: labels.map((l) => ({ label: l, seed_hex: seedOf(l).toString('hex'), public_key: pubOf[l] })), deployment_id: dep, deployment_genesis: 'genesis' },
  doc('w-02', 'wire-signature', 'A root-chain link from the genesis key to the second root key, signed by the genesis key', 'root_link', 'genesis', link),
  doc('w-03', 'wire-signature', 'A full-form catalogue, with a pinned endpoint, signed by the second root key', 'catalogue', 'root-2', fullCat),
  doc('w-04', 'wire-signature', 'A public-form catalogue signed by the second root key', 'catalogue', 'root-2', publicCat),
  doc('w-05', 'wire-signature', 'An identity answer signed by an instance key', 'identity', 'instance-cloud', identity),
  doc('w-06', 'wire-signature', 'A grant signed by an instance key', 'grant', 'instance-local', grant),
  { id: 'w-07', rule: 'wire-pin', kind: 'pin', title: 'The pin of a leaf certificate key: SHA-256 of the DER SubjectPublicKeyInfo', curve: 'P-256', scalar_label: 'leaf-lan', spki_der_base64: spki.toString('base64'), pin, pinned_in: 'w-03' },
  { id: 'w-08', rule: 'wire-grant', kind: 'exchange_shape', title: 'Asking the signed-in endpoint for a grant',
    request: { method: 'POST', path: '/api/endpoints/v1/grants', cookies: [COOKIE], headers: ['X-CSRF-Token', 'Origin', 'Content-Type'], csrf_token_from: 'GET /api/reader/v1/session of the same endpoint', origin: 'on that endpoint\'s allowlist', body: { audience_instance_id: 'C1' } },
    answer: { status: 200, body_schema: 'grant', body_from: 'w-06' } },
  { id: 'w-09', rule: 'wire-exchange', kind: 'exchange_shape', title: 'Presenting a grant to its audience: no cookie, no CSRF token, and the session cookie in the answer',
    request: { method: 'POST', path: '/api/endpoints/v1/exchange', cookies: [], headers: ['Origin', 'Content-Type'], origin: 'on the audience endpoint\'s allowlist', body: { grant } },
    answer: { status: 200, set_cookie: { name: COOKIE, attributes: ['Secure', 'HttpOnly', 'SameSite=Strict', 'Path=/'], domain: 'absent', value: 'never in the body' }, body: { expires: 1800043200 }, body_schema: 'exchange_answer' } },
  { id: 'w-10', rule: 'wire-endpoint-session', kind: 'exchange_shape', title: 'Checking the session of an endpoint that is not active, which also gives that endpoint\'s CSRF token',
    request: { method: 'GET', path: '/api/reader/v1/session', cookies: [COOKIE], headers: [], body: null },
    answer: { status: 200, body_has: ['csrf_token'], note: 'The token belongs to the endpoint whose cookie was sent and is sent to that endpoint only.' } },
  { id: 'w-11', rule: 'wire-endpoint-session', kind: 'exchange_shape', title: 'Signing out of an endpoint that is not active',
    request: { method: 'POST', path: '/api/reader/v1/logout', cookies: [COOKIE], headers: ['X-CSRF-Token', 'Origin'], body: null },
    answer: { status: 204, body: null } },
  { id: 'w-12', rule: 'wire-endpoint-session', kind: 'exchange_shape', title: 'Signing out where the session is already gone: 401, which counts as signed out',
    request: { method: 'POST', path: '/api/reader/v1/logout', cookies: [COOKIE], headers: ['X-CSRF-Token', 'Origin'], body: null },
    answer: { status: 401, meaning: 'already gone; nothing is queued for retry' } },
];
const wire = {
  contract, synthetic: true,
  note: 'Real Ed25519 and SPKI-pin vectors made with node:crypto from fixed synthetic seeds, and the request and answer shapes of the wire details. Nothing here is secret: every seed is derived from a made-up label, every host is a reserved example name. The validator verifies each vector with node:crypto.',
  seed_rule: `The seed of a label is the SHA-256 (32 bytes) of the UTF-8 text ${SEED_PREFIX}<label>, used as the Ed25519 private key seed. The P-256 scalar of a label is the same 32 bytes.`,
  text_rules: { signature: 'base64url without padding of the 64 raw Ed25519 bytes, 86 characters', public_key: 'base64url without padding of the 32 raw bytes, 43 characters', pin: 'base64url without padding of the SHA-256 of the DER SubjectPublicKeyInfo, 43 characters', canonical_form: 'RFC 8785 (JCS) of the document without its signature field: for objects, arrays, strings and integers, keys sorted by UTF-16 code unit and no white space' },
  vectors,
};
emit('fixtures/wire.json', JSON.stringify(wire, null, 1) + '\n');
