// Generates fixtures/examples.json: golden documents signed by the reference, and documents each schema must refuse. Run by gen-endpoint-discovery.mjs.
import { emit, readJson } from './common.mjs';
import { signCatalogue, sign, deploymentIdOf, pub, CONTRACT_VERSION } from '../../endpoint-discovery-reference.mjs';
const w = readJson('fixtures/world.json');
const dep = deploymentIdOf(pub('key-d1-root'));
const idBody = { contract: `mecon-endpoint-discovery/${CONTRACT_VERSION}`, deployment_id: dep, instance_id: 'L1', host: 'local.example.org', nonce: 'n1-ep-local', authz_age_s: 0, id_scope: 'deployment', catalogue_version: 1 };
const gBody = { iss: 'L1', aud: 'C1', user: 'u1', jti: 'L1-j1', exp: 60, session_exp: 604800, deployment_id: dep };
const grant = { ...gBody, signature: sign('key-l1', gBody) };
const cat = signCatalogue(w.catalogues['cat-v1']);
const inv = { deployment_id: dep, bootstrap_origin: 'https://local.example.org', invite_token: 'AbCdEfGhIjKlMnOpQrSt_-' };
const ex = {
  note: 'Golden examples of each document, and documents each schema must refuse. The signed ones are what the reference produces for the made-up world.',
  catalogue: cat,
  identity: { ...idBody, signature: sign('key-l1', idBody) },
  grant_documents: { grant, grant_request: { audience_instance_id: 'C1' }, exchange_request: { grant } },
  handoff: { contract: `mecon-endpoint-discovery/${CONTRACT_VERSION}`, deployment_id: dep, from: 'ep-local', to: 'ep-cloud', drafts: [{ id: 'd1', text: 'a draft' }], attempts: { a1: { state: 'ambiguous', instance: 'L1' } } },
  invitation: inv,
  invalid: {
    invitation_http_origin: { ...inv, bootstrap_origin: 'http://local.example.org' },
    invitation_origin_with_path: { ...inv, bootstrap_origin: 'https://local.example.org/api' },
    invitation_short_token: { ...inv, invite_token: 'abcdefghijklmnopqrstu' },
    invitation_padded_token: { ...inv, invite_token: 'abcdefghijklmnopqrstuv==' },
    invitation_without_token_field: (({ invite_token, ...r }) => r)(inv),
    catalogue_http_origin: { ...cat, endpoints: [{ ...cat.endpoints[0], origin: 'http://local.example.org' }] },
    catalogue_origin_with_path: { ...cat, endpoints: [{ ...cat.endpoints[0], origin: 'https://local.example.org/api/session-lookup/v1' }] },
    catalogue_unknown_kind: { ...cat, endpoints: [{ ...cat.endpoints[0], kind: 'satellite' }] },
    catalogue_pinned_without_pins: { ...cat, endpoints: [{ ...cat.endpoints[0], tls: { mode: 'pinned_spki' } }] },
    catalogue_nine_endpoints: { ...cat, endpoints: Array.from({ length: 9 }, (_, i) => ({ ...cat.endpoints[0], id: `ep-${i}` })) },
    identity_without_nonce: (({ nonce, ...r }) => r)({ ...idBody, signature: 'x' }),
    identity_bad_scope: { ...idBody, id_scope: 'global', signature: 'x' },
    grant_without_audience: (({ aud, ...r }) => r)(grant),
    handoff_with_a_credential: { ...{ contract: `mecon-endpoint-discovery/${CONTRACT_VERSION}`, deployment_id: dep, from: 'ep-local', to: 'ep-cloud', drafts: [], attempts: {} }, session_id: 'L1-s1' },
    handoff_bad_attempt_state: { contract: `mecon-endpoint-discovery/${CONTRACT_VERSION}`, deployment_id: dep, from: 'ep-local', to: 'ep-cloud', drafts: [], attempts: { a1: { state: 'queued', instance: 'L1' } } },
  },
};
emit('fixtures/examples.json', JSON.stringify(ex, null, 1) + '\n');
