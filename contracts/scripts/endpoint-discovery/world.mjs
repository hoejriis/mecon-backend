// Generates fixtures/world.json: the made-up world, with the signed catalogues it can serve. Run by gen-endpoint-discovery.mjs.
import { emit } from './common.mjs';
import { deploymentIdOf, isPrivateEntry, pub, pinOf, CONTRACT_VERSION } from '../../endpoint-discovery-reference.mjs';
const ent = (id, kind, inst, key, origin, tls = { mode: 'public_ca' }) => ({ id, kind, instance_id: inst, instance_key: key, origin, tls });
const E = {
  local: ent('ep-local', 'local', 'L1', 'key-l1', 'https://local.example.org'),
  cloud: ent('ep-cloud', 'cloud', 'C1', 'key-c1', 'https://cloud.example.org'),
  proxy: ent('ep-proxy', 'proxy', 'L1', 'key-l1', 'https://proxy.example.org'),
  lan: ent('ep-lan', 'local', 'L1', 'key-l1', 'https://192.168.1.20:8443', { mode: 'pinned_spki', pins: [pinOf('lan')] }),
  foreign: ent('ep-foreign', 'cloud', 'X2', 'key-x2', 'https://other.example.org'),
  given: ent('ep-given', 'cloud', 'G1', 'key-g1', 'https://given.example.org'),
  givenB: ent('ep-given-b', 'cloud', 'G2', 'key-g2', 'https://given-b.example.org'),
};
// D3 is a Deployment taken over from another peer: its id is the one its devices pinned at first provisioning, 16 random bytes,
// not the hash of its genesis key.
const GIVEN_ID = 'dep_5b0e7c19d4a2386f1e90ab34c7d58f26';
const body = (version, eps, extra = {}) => ({
  contract: `mecon-endpoint-discovery/${CONTRACT_VERSION}`, deployment_id: deploymentIdOf(pub('key-d1-root')), genesis_label: 'key-d1-root', root_label: 'key-d1-root',
  form: eps.some(isPrivateEntry) ? 'full' : 'public', version, issued_at: 0, expires_at: 2592000, endpoints: eps, revoked_instances: [], ...extra,
});
const gbody = (version, extra = {}) => body(version, [E.given], { deployment_id: GIVEN_ID, deployment_id_form: 'given', genesis_label: 'key-d3-root', root_label: 'key-d3-root', ...extra });
const cats = {
  'cat-v1': { signed_by: 'key-d1-root', body: body(1, [E.local, E.cloud, E.proxy]) },
  'cat-v2': { signed_by: 'key-d1-root', body: body(2, [E.local, E.cloud, E.proxy, E.lan]) },
  'cat-v3-no-proxy': { signed_by: 'key-d1-root', body: body(3, [E.local, E.cloud]) },
  'cat-v3-revoked-cloud': { signed_by: 'key-d1-root', body: body(3, [E.local, E.cloud, E.proxy], { revoked_instances: ['C1'] }) },
  'cat-v1-tampered': { signed_by: 'key-d1-root', body: body(1, [E.local, E.cloud, E.proxy]), tamper_after: { version: 9 } },
  'cat-foreign': { signed_by: 'key-d2-root', body: { ...body(1, [E.foreign]), genesis_label: 'key-d2-root', root_label: 'key-d2-root', deployment_id: deploymentIdOf(pub('key-d2-root')) } },
  'cat-forged-id': { signed_by: 'key-d2-root', body: { ...body(1, [E.local]), genesis_label: 'key-d2-root', root_label: 'key-d2-root' } },
  'cat-http': { signed_by: 'key-d1-root', body: body(1, [{ ...E.local, origin: 'http://local.example.org' }, E.cloud]) },
  'cat-path': { signed_by: 'key-d1-root', body: body(1, [{ ...E.local, origin: 'https://local.example.org/api/session-lookup/v1' }, E.cloud]) },
  'cat-duplicate': { signed_by: 'key-d1-root', body: body(1, [E.local, E.local]) },
  'cat-too-long': { signed_by: 'key-d1-root', body: body(1, [E.local, E.cloud], { expires_at: 99999999 }) },
  'cat-with-foreign-endpoint': { signed_by: 'key-d1-root', body: body(2, [E.local, E.cloud, E.proxy, E.foreign]) },
  'cat-rot-new': { signed_by: 'key-d1-n1', chain: [['key-d1-root', 'key-d1-n1']], body: body(5, [E.local, E.cloud, E.proxy], { root_label: 'key-d1-n1' }) },
  'cat-rot-unannounced': { signed_by: 'key-d1-x', body: body(4, [E.local, E.cloud, E.proxy], { root_label: 'key-d1-x' }) },
  'cat-v4-old-root': { signed_by: 'key-d1-root', body: body(4, [E.local, E.cloud, E.proxy]) },
  'cat-short': { signed_by: 'key-d1-root', body: body(1, [E.local, E.cloud, E.proxy], { expires_at: 7200 }) },
  'cat-nine': { signed_by: 'key-d1-root', body: body(1, Array.from({ length: 9 }, (_, i) => ent('ep-x' + i, 'cloud', 'C1', 'key-c1', 'https://x' + i + '.example.org'))) },
  'cat-kind': { signed_by: 'key-d1-root', body: body(1, [{ ...E.local, kind: 'satellite' }]) },
  'cat-late': { signed_by: 'key-d1-root', body: body(2, [E.local, E.cloud, E.proxy], { issued_at: 7900000, expires_at: 10000000 }) },
  'cat-bad-chain': { signed_by: 'key-d1-n1', chain: [['key-d1-root', 'key-d1-n1']], body: body(5, [E.local, E.cloud], { root_label: 'key-d1-n1' }), tamper_after: { root_chain: [{ from: 'key-d1-root', to: 'key-d1-n1', signature: 'A'.repeat(86) }] } },
  'cat-v2-rtt': { signed_by: 'key-d1-root', body: body(2, [{ ...E.local, rtt_hint_ms: 5 }, E.cloud, E.proxy, { ...E.lan, rtt_hint_ms: 30 }]) },
  'cat-bad-public': { signed_by: 'key-d1-root', body: body(2, [E.local, E.lan], { form: 'public' }) },
  'cat-v3-revoked-local': { signed_by: 'key-d1-root', body: body(3, [E.cloud], { form: 'public', revoked_instances: ['L1'] }) },
  'cat-v1-alt': { signed_by: 'key-d1-root', body: body(1, [E.local, E.cloud]) },
  'cat-v1-ext-same': { signed_by: 'key-d1-root', body: body(1, [E.local, E.cloud, E.proxy], { issued_at: 1000, expires_at: 2593000 }) },
  'cat-v2-ext': { signed_by: 'key-d1-root', body: body(2, [E.local, E.cloud, E.proxy], { issued_at: 1000, expires_at: 2593000 }) },
  'cat-g1': { signed_by: 'key-d3-root', body: gbody(1) },
  'cat-g2': { signed_by: 'key-d3-root', body: gbody(2) },
  'cat-g-rot': { signed_by: 'key-d3-n1', chain: [['key-d3-root', 'key-d3-n1']], body: gbody(3, { root_label: 'key-d3-n1' }) },
  'cat-g-rot-2': { signed_by: 'key-d3-n1', chain: [['key-d3-root', 'key-d3-n1']], body: gbody(4, { root_label: 'key-d3-n1' }) },
  'cat-g-other-id': { signed_by: 'key-d3-root', body: gbody(2, { deployment_id: 'dep_9c41d6e0a7b3528f4d1e6a0b3c97f815' }) },
  'cat-g-other-genesis': { signed_by: 'key-d4-root', body: gbody(2, { genesis_label: 'key-d4-root', root_label: 'key-d4-root' }) },
  'cat-g-labelled-derived': { signed_by: 'key-d3-root', body: gbody(2, { deployment_id_form: 'derived' }) },
  'cat-g-unlabelled': { signed_by: 'key-d3-root', body: (() => { const b = gbody(2); delete b.deployment_id_form; return b; })() },
  'cat-d1-explicit': { signed_by: 'key-d1-root', body: body(1, [E.local, E.cloud, E.proxy], { deployment_id_form: 'derived' }) },
  'cat-forged-id-explicit': { signed_by: 'key-d2-root', body: { ...body(1, [E.local], { deployment_id_form: 'derived' }), genesis_label: 'key-d2-root', root_label: 'key-d2-root' } },
  'cat-forged-id-given': { signed_by: 'key-d2-root', body: { ...body(2, [E.local], { deployment_id_form: 'given' }), genesis_label: 'key-d2-root', root_label: 'key-d2-root' } },
  'cat-id-form-unknown': { signed_by: 'key-d1-root', body: body(1, [E.local, E.cloud, E.proxy], { deployment_id_form: 'adopted' }) },
  'cat-fresh': { signed_by: 'key-d1-root', body: body(2, [E.local, E.cloud, E.proxy], { issued_at: 10000, expires_at: 2600000 }) },
};
const world = {
  contract: `mecon-endpoint-discovery/${CONTRACT_VERSION}`, synthetic: true,
  note: 'A made-up world: three Deployments (one with a given id), five instances, seven endpoints and the signed catalogues they may serve. Every name uses the reserved example.org domain or a reserved address; every key is a label for a stand-in signature; the real Ed25519 vectors are in wire.json.',
  deployments: { D1: { genesis_key: 'key-d1-root' }, D2: { genesis_key: 'key-d2-root' }, D3: { genesis_key: 'key-d3-root', deployment_id: GIVEN_ID } },
  instances: { L1: { deployment: 'D1', key: 'key-l1', id_scope: 'deployment' }, C1: { deployment: 'D1', key: 'key-c1', id_scope: 'deployment' }, X2: { deployment: 'D2', key: 'key-x2', id_scope: 'deployment' }, G1: { deployment: 'D3', key: 'key-g1', id_scope: 'deployment' }, G2: { deployment: 'D3', key: 'key-g2', id_scope: 'deployment' } },
  endpoints: {
    'ep-local': { origin: E.local.origin, instance: 'L1', via: 'direct', spki: pinOf('l1') },
    'ep-cloud': { origin: E.cloud.origin, instance: 'C1', via: 'direct', spki: pinOf('c1') },
    'ep-proxy': { origin: E.proxy.origin, instance: 'L1', via: 'proxy', spki: pinOf('px') },
    'ep-lan': { origin: E.lan.origin, instance: 'L1', via: 'direct', spki: pinOf('lan') },
    'ep-foreign': { origin: E.foreign.origin, instance: 'X2', via: 'direct', spki: pinOf('x2') },
    'ep-given': { origin: E.given.origin, instance: 'G1', via: 'direct', spki: pinOf('g1'), catalogue: 'cat-g1' },
    'ep-given-b': { origin: E.givenB.origin, instance: 'G2', via: 'direct', spki: pinOf('g2'), catalogue: 'cat-g1' },
  },
  default_catalogue: 'cat-v1',
  catalogues: cats,
};
emit('fixtures/world.json', JSON.stringify(world, null, 1) + '\n');
