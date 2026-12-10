// Generates fixtures/examples.json: a golden audit entry and token record, and documents their schemas must refuse.
// Run by gen-access-tokens.mjs.
import { emit } from './common.mjs';

const audit = { id: 'aud-2', at: 1000020, actor_id: 'u-owner-a', action: 'token_revoked', class: 'connector', token_id: 'tok-1', binding: { device_id: 'dev-1' }, fleet_id: null, expires_at: 8776020, reason: 'minter_lost_role' };
const token = { id: 'tok-1', class: 'agent', label: 'ops agent', binding: { areas: ['devices', 'events'], access: 'read' }, fleet_id: 'fl-a', minted_by: 'u-admin', created_at: 1000020, expires_at: 3592020, last_used_at: null, revoked_at: null, revoked_reason: null, rate_limit_per_min: 120 };
const device = { ...token, id: 'tok-2', class: 'bridge', binding: { device_id: 'dev-1' } };
delete device.rate_limit_per_min;
const SYNTHETIC = `mtk_${'0'.repeat(63)}1`;
const ex = {
  note: 'Synthetic. A golden audit entry and token record, and documents the schemas must refuse. The secret below is a counter, not a secret.',
  audit_entry: audit,
  token_record: token,
  token_record_device: device,
  invalid: {
    audit_with_a_secret: { ...audit, secret: SYNTHETIC },
    audit_with_a_hash: { ...audit, secret_sha256: 'a'.repeat(64) },
    audit_unknown_action: { ...audit, action: 'token_read' },
    audit_revoke_without_reason: (({ reason, ...r }) => r)(audit),
    audit_mint_with_reason: { ...audit, action: 'token_minted' },
    audit_without_actor: (({ actor_id, ...r }) => r)(audit),
    audit_without_expiry: (({ expires_at, ...r }) => r)(audit),
    token_with_a_secret: { ...token, secret: SYNTHETIC },
    token_with_a_hash: { ...token, secret_sha256: 'a'.repeat(64) },
    token_until_revoked: { ...token, expires_at: null },
    token_without_expiry: (({ expires_at, ...r }) => r)(token),
    token_unknown_class: { ...token, class: 'master' },
    token_unknown_area: { ...token, binding: { areas: ['radio'], access: 'read' } },
    token_no_area: { ...token, binding: { areas: [], access: 'read' } },
    token_agent_bound_to_a_device: { ...token, binding: { device_id: 'dev-1' } },
    token_device_bound_to_areas: { ...device, binding: { areas: ['devices'], access: 'read' } },
    token_device_with_a_rate: { ...device, rate_limit_per_min: 120 },
    token_agent_without_a_rate: (({ rate_limit_per_min, ...r }) => r)(token),
    token_revoked_without_a_reason: { ...token, revoked_at: 1000080 },
    token_reason_without_a_revocation: { ...token, revoked_reason: 'revoked' },
  },
};
emit('fixtures/examples.json', JSON.stringify(ex, null, 1) + '\n');
