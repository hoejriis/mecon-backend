// Generates fixtures/examples.json: a golden audit entry and documents its schema must refuse. Run by gen-device-management.mjs.
import { emit } from './common.mjs';

const audit = { id: 'aud-1', at: 1000000, actor_id: 'u-owner-a', action: 'update_started', fleet_id: 'fl-a', device_id: 'dev-1', job_id: 'job-1', preview_id: 'prv-1', release_id: 'rel-3', request_id: 'req-3' };
const ex = {
  note: 'Synthetic. Golden audit entries, and documents the audit schemas must refuse.',
  audit_entry: audit,
  audit_entry_assignment: { id: 'aud-2', at: 1000001, actor_id: 'u-owner-a', action: 'device_assigned', fleet_id: 'fl-a', device_id: 'dev-3', job_id: 'job-2', preview_id: 'prv-2', target_user_id: 'u-user-1', request_id: 'req-9' },
  audit_entry_system: { id: 'aud-3', at: 1000002, actor_id: 'system', action: 'device_unassigned', fleet_id: 'fl-a', device_id: 'dev-1', job_id: 'job-3', target_user_id: 'u-user-1', revocation_id: 'revocation-1', request_id: 'req-12' },
  audit_entry_config: { id: 'aud-4', at: 1000003, actor_id: 'u-owner-a', action: 'config_requested', fleet_id: 'fl-a', device_id: 'dev-6', job_id: 'job-4', preview_id: 'prv-4', config_keys: ['tx', 'region.default'], request_id: 'req-14' },
  audit_entry_move: { id: 'aud-5', at: 1000004, actor_id: 'u-owner-a', action: 'device_moved', fleet_id: 'fl-e', from_fleet_id: 'fl-a', device_id: 'dev-2', job_id: 'job-5', preview_id: 'prv-5', target_user_id: 'u-user-2', request_id: 'req-16' },
  audit_entry_console: { id: 'aud-6', at: 1000005, actor_id: 'u-owner-a', action: 'console_requested', fleet_id: 'fl-a', device_id: 'dev-6', job_id: 'job-6', preview_id: 'prv-6', line_bytes: 12, request_id: 'req-18' },
  audit_entry_logtail: { id: 'aud-7', at: 1000006, actor_id: 'u-owner-a', action: 'logtail_started', fleet_id: 'fl-a', device_id: 'dev-6', subscription_id: 'tail-1', request_id: 'req-19' },
  invalid: {
    audit_with_a_version: { ...audit, version: '0.3.21' },
    audit_with_a_log_line: { ...audit, log: 'boot ok' },
    audit_with_a_result: { ...audit, result: { kind: 'health' } },
    audit_with_a_name: { ...audit, device_name: 'kitchen' },
    audit_without_actor: (({ actor_id, ...r }) => r)(audit),
    audit_without_request: (({ request_id, ...r }) => r)(audit),
    audit_unknown_action: { ...audit, action: 'log_read' },
    audit_job_not_an_id: { ...audit, job_id: 'the update' },
    audit_release_with_spaces: { ...audit, release_id: 'release three' },
    audit_ids_in_a_list: { ...audit, job_id: ['job-1'] },
    audit_time_negative: { ...audit, at: -1 },
    audit_revocation_not_an_id: { ...audit, revocation_id: 'the disable' },
    audit_with_the_account_address: { ...audit, target_user_id: 'u-user-1', account_address: 'a@example.org' },
    audit_config_key_with_a_value: { ...audit, action: 'config_requested', config_keys: ['tx=20'] },
    audit_config_secret_key: { ...audit, action: 'config_requested', config_keys: ['wifi.profile.1.pwd'] },
    audit_config_values: { ...audit, action: 'config_requested', config_keys: ['tx'], values: { tx: 20 } },
    audit_config_keys_empty: { ...audit, action: 'config_requested', config_keys: [] },
    audit_config_key_twice: { ...audit, action: 'config_requested', config_keys: ['tx', 'tx'] },
    audit_move_from_not_an_id: { ...audit, action: 'device_moved', fleet_id: 'fl-e', from_fleet_id: 'the north fleet' },
    audit_move_with_a_fleet_name: { ...audit, action: 'device_moved', fleet_id: 'fl-e', from_fleet_id: 'fl-a', fleet_name: 'North fleet' },
    audit_move_without_the_fleet_left: { ...audit, action: 'device_moved', fleet_id: 'fl-e' },
    audit_fleet_left_on_a_revocation: { ...audit, action: 'credentials_revoked', from_fleet_id: 'fl-a' },
    audit_lost_with_a_location: { ...audit, action: 'device_reported_lost', last_location: '1.23,2.34' },
    audit_revoked_with_the_node_key: { ...audit, action: 'credentials_revoked', node_key: '00'.repeat(32) },
    audit_console_with_the_line: { ...audit, action: 'console_requested', line_bytes: 12, line: 'set name abc' },
    audit_console_with_a_hash: { ...audit, action: 'console_requested', line_bytes: 12, line_sha256: '00'.repeat(32) },
    audit_console_length_too_long: { ...audit, action: 'console_requested', line_bytes: 160 },
    audit_console_with_the_reply: { ...audit, action: 'console_requested', line_bytes: 8, reply: 'ok' },
    audit_logtail_with_a_line: { ...audit, action: 'logtail_started', subscription_id: 'tail-1', log_line: 'refused write' },
    audit_logtail_not_an_id: { ...audit, action: 'logtail_started', subscription_id: 'the tail' },
  },
};
void audit;
emit('fixtures/examples.json', JSON.stringify(ex, null, 1) + '\n');
