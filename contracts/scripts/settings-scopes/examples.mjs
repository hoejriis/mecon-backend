// Generates fixtures/examples.json: a golden audit entry and setting entity, and documents their schemas must refuse.
// Run by gen-settings-scopes.mjs.
import { emit } from './common.mjs';

const audit = { id: 'aud-1', at: 1000000, actor_id: 'u-owner-a', action: 'changes_applied', scope: 'device', subject_id: 'dev-1', keys: ['radio.preset', 'device.name'], request_id: 'req-3', preview_id: 'prv-1', fleet_id: 'fl-a' };
const setting = { kind: 'setting', entity: 'fleet/fl-a/fleet.name', stamp: '3@peer-a:2', data: { scope: 'fleet', subject_id: 'fl-a', key: 'fleet.name', value: 'Home', based_on: '2@peer-b:1' } };
const ex = {
  note: 'Synthetic. A golden audit entry and setting entity, and documents the schemas must refuse.',
  audit_entry: audit,
  setting_entity: setting,
  setting_entity_reset: { ...setting, data: { ...setting.data, value: 'fleet', removed: true } },
  setting_entity_secret_state: { kind: 'setting', entity: 'fleet/fl-a/defaults.wifi.psk', stamp: '1@peer-a:1', data: { scope: 'fleet', subject_id: 'fl-a', key: 'defaults.wifi.psk', value: { state: 'set', set_at: 1000000 }, based_on: null } },
  invalid: {
    audit_with_a_value: { ...audit, value: 'preset-b' },
    audit_with_a_secret: { ...audit, secret: 'x' },
    audit_without_actor: (({ actor_id, ...r }) => r)(audit),
    audit_unknown_action: { ...audit, action: 'secret_read' },
    audit_unknown_scope: { ...audit, scope: 'planet' },
    audit_keys_not_names: { ...audit, keys: ['Radio Preset'] },
    setting_secret_with_a_value: { ...setting, data: { scope: 'fleet', subject_id: 'fl-a', key: 'defaults.wifi.psk', value: { state: 'set', set_at: 1, value: 'x' }, based_on: null } },
    setting_secret_as_a_field: { ...setting, data: { ...setting.data, secret: 'x' } },
    setting_without_subject: { ...setting, data: { scope: 'fleet', key: 'fleet.name', value: 'Home', based_on: null } },
    setting_entity_without_subject: { ...setting, entity: 'fleet/fleet.name' },
    setting_without_stamp: (({ stamp, ...r }) => r)(setting),
    setting_without_based_on: { ...setting, data: (({ based_on, ...r }) => r)(setting.data) },
    setting_stamp_without_instance: { ...setting, stamp: '3@peer-a' },
    audit_stamp_not_a_stamp: { ...audit, stamp: 'later' },
    setting_other_kind: { ...setting, kind: 'membership' },
    setting_removed_false: { ...setting, data: { ...setting.data, removed: false } },
    setting_unknown_scope: { ...setting, entity: 'planet/x/fleet.name', data: { ...setting.data, scope: 'planet' } },
  },
};
void audit;
emit('fixtures/examples.json', JSON.stringify(ex, null, 1) + '\n');
