// Generates fixtures/examples.json: a golden attempt record, two the schema must accept although a reader may not
// understand them, and records it must refuse. Run by gen-cross-peer-sends.mjs.
import { emit } from './common.mjs';
import { CONTRACT_VERSION, digestOf } from '../../cross-peer-sends-reference.mjs';

const record = {
  contract: `mecon-cross-peer-sends/${CONTRACT_VERSION}`, deployment_id: 'dep-sample-1', identity_id: 'ident-1', client_attempt_id: 'att-1',
  id: 'peer-a:1', body_digest: digestOf({ text: 'hello' }), peer_id: 'peer-a', state: 'accepted', tier_at_accept: 2, transmissions: 0, selection_rule: 1, rev: 1,
};
const { body_digest, ...noDigest } = record;
const ex = {
  note: 'Synthetic. The record a peer federates about an attempt it accepted, and records its schema must refuse.',
  record,
  record_with_new_fields: { ...record, contract: 'mecon-cross-peer-sends/1.1.0', x_priority: 'high', x_extra: { nested: [1, 2] } },
  record_in_new_state: { ...record, contract: 'mecon-cross-peer-sends/1.1.0', state: 'paused' },
  invalid: {
    record_without_digest: noDigest,
    record_digest_without_algorithm: { ...record, body_digest: record.body_digest.slice('sha256:'.length) },
    record_digest_uppercase: { ...record, body_digest: record.body_digest.toUpperCase() },
    record_tier_three: { ...record, tier_at_accept: 3 },
    record_without_tier_at_accept: (({ tier_at_accept, ...r }) => r)(record),
    // U+1F600 sorts before U+FF5E by UTF-16 code unit and after it by code point: the order depends on the language.
    record_peer_id_astral: { ...record, peer_id: 'peer-\u{1F600}' },
    record_peer_id_bmp_high: { ...record, peer_id: 'peer-\uFF5E' },
    record_peer_id_empty: { ...record, peer_id: '' },
    record_negative_transmissions: { ...record, transmissions: -1 },
    record_without_peer: (({ peer_id, ...r }) => r)(record),
    record_revision_zero: { ...record, rev: 0 },
    record_other_contract: { ...record, contract: 'mecon-endpoint-discovery/1.0.0-draft.1' },
    record_state_with_space: { ...record, state: 'not sent' },
  },
};
void body_digest;
emit('fixtures/examples.json', JSON.stringify(ex, null, 1) + '\n');
