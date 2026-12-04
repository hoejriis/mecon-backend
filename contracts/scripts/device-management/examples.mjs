// Generates fixtures/examples.json: a golden audit entry and documents its schema must refuse. Run by gen-device-management.mjs.
import { emit } from './common.mjs';

const audit = { id: 'aud-1', at: 1000000, actor_id: 'u-owner-a', action: 'update_started', fleet_id: 'fl-a', device_id: 'dev-1', job_id: 'job-1', preview_id: 'prv-1', release_id: 'rel-3', request_id: 'req-3' };
const ex = {
  note: 'Synthetic. A golden audit entry, and documents the audit schemas must refuse.',
  audit_entry: audit,
  audit_entry_assignment: { id: 'aud-2', at: 1000001, actor_id: 'u-owner-a', action: 'device_assigned', fleet_id: 'fl-a', device_id: 'dev-3', job_id: 'job-2', preview_id: 'prv-2', target_user_id: 'u-user-1', request_id: 'req-9' },
  audit_entry_system: { id: 'aud-3', at: 1000002, actor_id: 'system', action: 'device_unassigned', fleet_id: 'fl-a', device_id: 'dev-1', job_id: 'job-3', target_user_id: 'u-user-1', revocation_id: 'revocation-1', request_id: 'req-12' },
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
  },
};
void audit;
emit('fixtures/examples.json', JSON.stringify(ex, null, 1) + '\n');
