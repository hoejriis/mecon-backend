// Generates fixtures/examples.json: a golden audit entry and documents its schema must refuse. Run by gen-admin-api.mjs.
import { emit } from './common.mjs';

const audit = { id: 'aud-1', at: 1000000, actor_id: 'u-admin', action: 'account_disabled', scope: 'account', subject_id: 'u-user-1', request_id: 'req-3', preview_id: 'prv-1' };
const ex = {
  note: 'Synthetic. A golden audit entry, and documents its schema must refuse.',
  audit_entry: audit,
  audit_entry_by_the_system: { id: 'aud-2', at: 1000001, actor_id: 'system', action: 'account_purged', scope: 'account', subject_id: 'u-gone', request_id: 'req-4' },
  invalid: {
    audit_with_a_value: { ...audit, value: 'x' },
    audit_with_a_message: { ...audit, message: 'text of a private message' },
    audit_with_a_credential: { ...audit, credential: 'x' },
    audit_without_actor: (({ actor_id, ...r }) => r)(audit),
    audit_unknown_action: { ...audit, action: 'message_read' },
    audit_unknown_scope: { ...audit, scope: 'message' },
    audit_scope_of_the_settings_contract: { ...audit, scope: 'infrastructure' },
    audit_action_of_the_settings_contract: { ...audit, action: 'setting_changed' },
    audit_with_keys: { ...audit, keys: ['display.brightness'] },
    audit_bad_subject: { ...audit, subject_id: 'u user' },
    audit_bad_request_id: { ...audit, request_id: 'r-3' },
  },
};
void audit;
emit('fixtures/examples.json', JSON.stringify(ex, null, 1) + '\n');
