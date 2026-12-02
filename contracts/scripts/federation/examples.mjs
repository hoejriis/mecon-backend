// Generates fixtures/examples.json: a golden event of each kind, the pages, the request authentication and the registry
// data the schemas must accept, and documents they must refuse. Run by gen-federation.mjs.
import { emit } from './common.mjs';
import { CONTRACT_VERSION, EMPTY_DIGEST, digestOf, sign, KINDS } from '../../federation-reference.mjs';

const contract = `mecon-federation/${CONTRACT_VERSION}`;
const dep = 'dep-sample-1';
const attemptRecord = {
  contract: 'mecon-cross-peer-sends/1.0.0-draft.1', deployment_id: dep, identity_id: 'ident-1', client_attempt_id: 'att-1', id: 'peer-a:1',
  body_digest: digestOf({ text: 'hello' }), peer_id: 'peer-a', state: 'accepted', tier_at_accept: 2, transmissions: 0, selection_rule: 1, rev: 1,
};
const entities = {
  user: { roles: ['device_user'] },
  membership: { fleet_id: 'fleet-1', user_id: 'user-1', role: 'owner' },
  assignment: { device_id: 'dev-1', fleet_id: 'fleet-1', user_id: 'user-1' },
  setting: { scope: 'deployment', key: 'retention_days', value: 365 },
  revocation: { target_kind: 'user', target_id: 'user-2', reason: 'disabled' },
  lift: { revocation_id: 'rev-1' },
  credential: { source_id: 'src-1', kind: 'native', state: 'active' },
  consent: { source_id: 'src-1', state: 'granted', deletion: false },
  message: { identity_id: 'ident-1', fleet_id: 'fleet-1', created_at: 1000, content_ref: digestOf({ sealed: 'message-1' }) },
};
const entityIds = { user: 'user-1', membership: 'fleet-1/user-1', assignment: 'dev-1', setting: 'deployment/retention_days', revocation: 'rev-1', lift: 'lift-1', credential: 'cred-1', consent: 'consent-1', message: 'msg-1' };
const event = (kind, n, data, o = {}) => ({ contract, deployment_id: dep, origin: 'peer-a', origin_seq: n, id: `peer-a:${n}`, kind, entity_id: entityIds[kind] ?? o.entity, op: 'put', lamport: n, data, ...o.extra });
const events = {};
let n = 0;
for (const k of Object.keys(entities)) events[k] = event(k, (n += 1), entities[k]);
events.attempt = event('attempt', (n += 1), attemptRecord, { entity: `${dep}/ident-1/att-1/peer-a` });
const retiring = { state: 'retiring', final_seq: 12, confirmation: { by: 'admin-1', at: 5000, action: 'wipe_after_convergence' } };
const retired = { state: 'retired', final_seq: 12, confirmation: retiring.confirmation, acked_by: 'peer-b', acked_seq: 12 };
events.peer = event('peer', (n += 1), { state: 'active' }, { entity: 'peer-b' });
const base = events.user;
const auth = { contract, deployment_id: dep, instance_id: 'peer-b', audience: 'peer-a', method: 'GET', path: '/api/federation/v1/events?after=cur_MTow&limit=100', body_digest: EMPTY_DIGEST, timestamp: 1000, nonce: 'peer-b-000001' };
const { signature: _s, ...noSig } = { signature: 0 };
void _s; void noSig;
const { id, ...noId } = base;
const ex = {
  note: 'Synthetic. One golden event of each kind, a page of the log and of a snapshot, the authentication of a request and the data of the registry, and documents the schemas must refuse.',
  events,
  entities,
  event_with_new_fields: { ...base, contract: 'mecon-federation/1.1.0', x_priority: 'high', x_extra: { nested: [1, 2] }, data: { ...base.data, x_theme: 'dark' } },
  event_of_new_kind: { ...base, contract: 'mecon-federation/1.1.0', id: 'peer-a:20', origin_seq: 20, kind: 'widget', entity_id: 'widget-1', data: { colour: 'green' } },
  event_of_new_operation: { ...base, contract: 'mecon-federation/1.1.0', id: 'peer-a:21', origin_seq: 21, op: 'merge', entity_id: 'user-1' },
  events_page: { events: [events.user, events.membership], next_cursor: 'cur_MTo0', has_more: true },
  snapshot_page: { entries: [events.setting, events.revocation], vector: { 'peer-a': 8, 'peer-b': 3 }, next: 'snap_1_9_2', has_more: true, resume_cursor: 'cur_MTo5' },
  request_auth: { ...auth, signature: sign('peer-b', auth) },
  registry: { active: { state: 'active' }, retiring, retired },
  invalid: {
    events: {
      event_without_origin: (({ origin, ...e }) => e)(base),
      event_without_id: noId,
      event_sequence_zero: { ...base, origin_seq: 0 },
      event_origin_with_space: { ...base, origin: 'peer a' },
      event_origin_astral: { ...base, origin: 'peer-\u{1F600}', id: 'peer-\u{1F600}:1' },
      event_origin_bmp_high: { ...base, origin: 'peer-～', id: 'peer-～:1' },
      event_id_without_sequence: { ...base, id: 'peer-a' },
      event_without_operation: (({ op, ...e }) => e)(base),
      event_negative_lamport: { ...base, lamport: -1 },
      event_other_contract: { ...base, contract: 'mecon-cross-peer-sends/1.0.0-draft.1' },
      event_kind_with_capital: { ...base, kind: 'User' },
      event_put_without_data: (({ data, ...e }) => e)(base),
      event_empty_entity: { ...base, entity_id: '' },
    },
    pages: {
      page_without_has_more: { events: [], next_cursor: 'cur_MTow' },
      page_cursor_not_opaque_prefix: { events: [], next_cursor: '1:0', has_more: false },
      page_of_501_events: { events: Array.from({ length: 501 }, () => base), next_cursor: 'cur_MTow', has_more: false },
      snapshot_without_vector: { entries: [], next: null, has_more: false, resume_cursor: 'cur_MTow' },
      snapshot_vector_negative: { entries: [], vector: { 'peer-a': -1 }, next: null, has_more: false, resume_cursor: 'cur_MTow' },
    },
    requests: {
      request_without_nonce: (({ nonce, ...r }) => r)({ ...auth, signature: 'sig:x' }),
      request_post: { ...auth, method: 'POST', signature: 'sig:x' },
      request_unsigned: { ...auth, signature: '' },
      request_audience_non_ascii: { ...auth, audience: 'peer-～', signature: 'sig:x' },
      request_digest_without_algorithm: { ...auth, body_digest: EMPTY_DIGEST.slice('sha256:'.length), signature: 'sig:x' },
      request_other_route: { ...auth, path: '/api/reader/v1/messages', signature: 'sig:x' },
      request_short_nonce: { ...auth, nonce: 'abc', signature: 'sig:x' },
    },
    registry: {
      retiring_without_confirmation: { state: 'retiring', final_seq: 3 },
      retiring_without_final: { state: 'retiring', confirmation: retiring.confirmation },
      retired_without_ack: { state: 'retired', final_seq: 12, confirmation: retiring.confirmation },
      confirmation_for_another_action: { ...retiring, confirmation: { ...retiring.confirmation, action: 'keep_data' } },
      confirmation_without_administrator: { ...retiring, confirmation: { at: 5000, action: 'wipe_after_convergence' } },
      state_that_goes_back: { state: 'rejoining' },
    },
    entities: {
      user_without_roles: { kind: 'user', data: { display: 'x' } },
      user_with_unknown_role: { kind: 'user', data: { roles: ['root'] } },
      lift_without_revocation: { kind: 'lift', data: {} },
      membership_removed_as_text: { kind: 'membership', data: { fleet_id: 'f', user_id: 'u', role: 'owner', removed: 'yes' } },
      assignment_without_device: { kind: 'assignment', data: { fleet_id: 'fleet-1', user_id: 'user-1' } },
      credential_without_source: { kind: 'credential', data: { kind: 'native', state: 'active' } },
      credential_of_unknown_kind: { kind: 'credential', data: { source_id: 'src-1', kind: 'magic', state: 'active' } },
      consent_without_deletion: { kind: 'consent', data: { source_id: 'src-1', state: 'granted' } },
      message_with_content_instead_of_reference: { kind: 'message', data: { identity_id: 'ident-1', fleet_id: 'fleet-1', created_at: 1, content_ref: 'hello there' } },
      revocation_of_an_instance: { kind: 'revocation', data: { target_kind: 'instance', target_id: 'peer-b' } },
    },
  },
};
void KINDS;
emit('fixtures/examples.json', JSON.stringify(ex, null, 1) + '\n');
