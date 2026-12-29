// The synthetic world every case starts from (cases/world.json), before a case's own `setup` patch. All ids are made up.
const ALL_DEVICE_KEYS = ['display.brightness', 'sound.enabled', 'bluetooth.discoverable', 'device.name', 'radio.preset', 'radio.region', 'telemetry.mode', 'broker.primary', 'wifi.psk'];
export const WORLD = {
  deployment_id: 'dep-sample-1',
  now: 1000000,
  features: { co_owners: false },
  users: {
    'u-admin': { admin: true },
    'u-both': { admin: true },
    'u-owner-a': {},
    'u-owner-a2': {},
    'u-owner-b': {},
    'u-user-1': {},
    'u-user-2': {},
    'u-user-3': {},
    'u-outsider': {},
    'u-gone': { disabled: true },
  },
  fleets: {
    'fl-a': { owners: ['u-owner-a'], members: ['u-user-1', 'u-user-2'] },
    'fl-b': { owners: ['u-owner-b'], members: ['u-user-3'] },
    'fl-c': { owners: ['u-both'], members: [] },
  },
  devices: {
    'dev-1': { fleet: 'fl-a', assigned: 'u-user-1', connected_by: 'u-user-1', connection_peer: 'peer-a', capabilities: ALL_DEVICE_KEYS },
    'dev-2': { fleet: 'fl-a', assigned: 'u-user-2', connected_by: null, capabilities: ALL_DEVICE_KEYS },
    'dev-3': { fleet: 'fl-a', assigned: null, connected_by: 'u-outsider', capabilities: ALL_DEVICE_KEYS },
    'dev-4': { fleet: 'fl-a', assigned: 'u-owner-a', connected_by: null, capabilities: ['display.brightness', 'sound.enabled', 'bluetooth.discoverable'] },
    'dev-5': { fleet: 'fl-b', assigned: 'u-owner-b', connected_by: null, capabilities: ALL_DEVICE_KEYS },
  },
  installations: { 'app-1': { user: 'u-user-1' }, 'app-2': { user: 'u-owner-a' } },
  nodes: { 'node-1': { serves: ['fl-a'] }, 'node-2': { serves: ['fl-b'] } },
};
