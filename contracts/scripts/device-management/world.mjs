// The synthetic world every case starts from (cases/world.json), before a case's own `setup` patch. All ids are made up.
import { syntheticKey, syntheticUid } from '../../device-management-reference.mjs';

const FULL = ['health.read', 'diagnostics.read', 'logs.read', 'update.ota', 'update.serial_dfu'];
export const WORLD = {
  deployment_id: 'dep-sample-1',
  now: 1000000,
  features: { downgrade: false },
  users: {
    'u-admin': { admin: true },
    'u-both': { admin: true },
    'u-owner-a': {},
    'u-owner-a2': {},
    'u-owner-b': {},
    'u-user-1': {},
    'u-user-2': {},
    'u-user-3': {},
    'u-user-4': {},
    'u-outsider': {},
    'u-gone': { disabled: true },
  },
  fleets: {
    'fl-a': { owners: ['u-owner-a'], members: ['u-user-1', 'u-user-2', 'u-user-4'] },
    'fl-b': { owners: ['u-owner-b'], members: ['u-user-3'] },
    'fl-c': { owners: ['u-both'], members: [] },
  },
  devices: {
    'dev-1': { fleet: 'fl-a', role: 'companion', hardware: 'hw-a', assigned: 'u-user-1', fingerprint: 'fp-aaaa-0001', firmware: '0.3.20', capabilities: FULL, online: true, connection_peer: 'peer-a', hold: { serial_dfu: true }, needs_recovery: false, identity_sync: 'none', update: null },
    'dev-2': { fleet: 'fl-a', role: 'companion', hardware: 'hw-a', assigned: 'u-user-2', fingerprint: 'fp-aaaa-0002', firmware: '0.3.20', capabilities: ['health.read', 'update.ota'], online: true, connection_peer: 'peer-a', hold: null, needs_recovery: false, identity_sync: 'none', update: null },
    'dev-3': { fleet: 'fl-a', role: 'companion', hardware: 'hw-a', assigned: null, fingerprint: 'fp-aaaa-0003', firmware: '0.3.20', capabilities: ['health.read', 'update.ota'], online: true, connection_peer: 'peer-a', hold: null, needs_recovery: false, identity_sync: 'none', update: null },
    'dev-4': { fleet: 'fl-a', role: 'companion', hardware: 'hw-b', assigned: 'u-owner-a', fingerprint: 'fp-aaaa-0004', firmware: '0.3.10', capabilities: [], online: true, connection_peer: 'peer-a', hold: null, needs_recovery: false, identity_sync: 'none', update: null },
    'dev-5': { fleet: 'fl-b', role: 'companion', hardware: 'hw-a', assigned: 'u-owner-b', fingerprint: 'fp-bbbb-0005', firmware: '0.3.20', capabilities: FULL, online: true, connection_peer: 'peer-a', hold: null, needs_recovery: false, identity_sync: 'none', update: null },
    'dev-6': { fleet: 'fl-a', role: 'repeater', hardware: 'hw-a', assigned: null, fingerprint: 'fp-aaaa-0006', firmware: '0.3.20', capabilities: FULL, online: true, connection_peer: 'peer-a', hold: null, needs_recovery: false, identity_sync: 'none', update: null },
    'dev-7': { fleet: 'fl-a', role: 'companion', hardware: 'hw-a', assigned: null, fingerprint: 'fp-aaaa-0007', firmware: '0.3.20', capabilities: ['health.read', 'update.serial_dfu'], online: true, connection_peer: 'peer-a', hold: null, needs_recovery: false, identity_sync: 'none', update: null },
    'dev-8': { fleet: 'fl-a', role: 'companion', hardware: 'hw-a', assigned: null, fingerprint: 'fp-aaaa-0008', firmware: '0.3.20', capabilities: ['health.read', 'update.ota'], online: false, connection_peer: 'peer-a', hold: null, needs_recovery: false, identity_sync: 'none', update: null },
    'dev-9': { fleet: 'fl-c', role: 'companion', hardware: 'hw-a', assigned: 'u-both', fingerprint: 'fp-cccc-0009', firmware: '0.3.20', capabilities: FULL, online: true, connection_peer: 'peer-a', hold: null, needs_recovery: false, identity_sync: 'none', update: null },
  },
  releases: {
    'rel-3': { version: '0.3.21', state: 'published', hardware: ['hw-a'], roles: ['companion', 'repeater'], methods: ['ota', 'serial_dfu'] },
    'rel-4': { version: '0.3.22', state: 'draft', hardware: ['hw-a'], roles: ['companion', 'repeater'], methods: ['ota', 'serial_dfu'] },
    'rel-5': { version: '0.3.19', state: 'published', hardware: ['hw-a'], roles: ['companion', 'repeater'], methods: ['ota', 'serial_dfu'] },
    'rel-6': { version: '0.3.21', state: 'published', hardware: ['hw-b'], roles: ['companion'], methods: ['ota'] },
    'rel-7': { version: '0.3.23', state: 'withdrawn', hardware: ['hw-a'], roles: ['companion', 'repeater'], methods: ['ota', 'serial_dfu'] },
    'rel-8': { version: '0.3.24', state: 'published', hardware: ['hw-a'], roles: ['companion', 'repeater'], methods: ['serial_dfu'] },
    'rel-9': { version: '0.3.20', state: 'published', hardware: ['hw-a'], roles: ['companion', 'repeater'], methods: ['ota', 'serial_dfu'] },
  },
};
// Each enrolled device carries the identity it was bound with: its own device id and node key (synthetic, derived from its name).
for (const [id, d] of Object.entries(WORLD.devices)) Object.assign(d, { uid: syntheticUid(id), node_key: syntheticKey(id).public_hex });
