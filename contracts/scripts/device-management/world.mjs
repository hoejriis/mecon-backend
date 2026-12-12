// The synthetic world every case starts from (cases/world.json), before a case's own `setup` patch. All ids are made up.
import { syntheticKey, syntheticUid } from '../../device-management-reference.mjs';

const FULL = ['health.read', 'diagnostics.read', 'logs.read', 'update.ota', 'update.serial_dfu', 'config.apply', 'reboot'];
export const WORLD = {
  deployment_id: 'dep-sample-1',
  now: 1000000,
  features: { downgrade: false },
  users: {
    'u-admin': { admin: true, name: 'Ada Admin (synthetic)' },
    'u-both': { admin: true, name: 'Bea Both (synthetic)' },
    'u-owner-a': { name: 'Cleo Owner (synthetic)', email: 'planted-address-owner-a@example.invalid' },
    'u-owner-a2': { name: 'Dan Owner (synthetic)', email: 'planted-address-owner-a2@example.invalid' },
    'u-owner-b': { name: 'Zed Owner (synthetic)' },
    'u-user-1': { name: 'Finn User (synthetic)', email: 'planted-address-user-1@example.invalid' },
    'u-user-2': { name: 'Gus User (synthetic)' },
    'u-user-3': { name: 'Hana User (synthetic)', email: 'planted-address-user-3@example.invalid' },
    'u-user-4': { name: 'Ida User (synthetic)', email: 'planted-address-user-4@example.invalid' },
    'u-outsider': { name: 'Jo Outsider (synthetic)', email: 'planted-address-outsider@example.invalid' },
    'u-gone': { disabled: true, name: 'Kit Gone (synthetic)', email: 'planted-address-gone@example.invalid' },
  },
  fleets: {
    'fl-a': { name: 'North fleet (synthetic)', owners: ['u-owner-a'], members: ['u-user-1', 'u-user-2', 'u-user-4'] },
    'fl-b': { name: 'East fleet (synthetic)', owners: ['u-owner-b'], members: ['u-user-3'] },
    'fl-c': { name: 'Admin fleet (synthetic)', owners: ['u-both'], members: [] },
    'fl-d': { name: 'Empty fleet (synthetic)', owners: ['u-owner-b'], members: [] },
  },
  devices: {
    'dev-1': { fleet: 'fl-a', role: 'companion', hardware: 'hw-a', assigned: 'u-user-1', fingerprint: 'fp-aaaa-0001', firmware: '0.3.20', capabilities: FULL, online: true, connection_peer: 'peer-a', hold: { serial_dfu: true }, needs_recovery: false, identity_sync: 'none', update: null },
    'dev-2': { fleet: 'fl-a', role: 'companion', hardware: 'hw-a', assigned: 'u-user-2', fingerprint: 'fp-aaaa-0002', firmware: '0.3.20', capabilities: ['health.read', 'update.ota'], online: true, connection_peer: 'peer-a', hold: null, needs_recovery: false, identity_sync: 'none', update: null },
    'dev-3': { fleet: 'fl-a', role: 'companion', hardware: 'hw-a', assigned: null, fingerprint: 'fp-aaaa-0003', firmware: '0.3.20', capabilities: ['health.read', 'update.ota'], online: true, connection_peer: 'peer-a', hold: null, needs_recovery: false, identity_sync: 'none', update: null },
    'dev-4': { fleet: 'fl-a', role: 'companion', hardware: 'hw-b', assigned: 'u-owner-a', fingerprint: 'fp-aaaa-0004', firmware: '0.3.10', capabilities: [], online: true, connection_peer: 'peer-a', hold: null, needs_recovery: false, identity_sync: 'none', update: null },
    'dev-5': { fleet: 'fl-b', role: 'companion', hardware: 'hw-a', assigned: 'u-owner-b', fingerprint: 'fp-bbbb-0005', firmware: '0.3.20', capabilities: FULL, online: true, connection_peer: 'peer-a', hold: null, needs_recovery: false, identity_sync: 'none', update: null },
    'dev-6': { fleet: 'fl-a', role: 'repeater', hardware: 'hw-a', assigned: null, fingerprint: 'fp-aaaa-0006', firmware: '0.3.20', capabilities: [...FULL, 'region.set', 'power.saving'], online: true, connection_peer: 'peer-a', hold: null, needs_recovery: false, identity_sync: 'none', update: null },
    'dev-7': { fleet: 'fl-a', role: 'companion', hardware: 'hw-a', assigned: null, fingerprint: 'fp-aaaa-0007', firmware: '0.3.20', capabilities: ['health.read', 'update.serial_dfu'], online: true, connection_peer: 'peer-a', hold: null, needs_recovery: false, identity_sync: 'none', update: null },
    'dev-8': { fleet: 'fl-a', role: 'companion', hardware: 'hw-a', assigned: null, fingerprint: 'fp-aaaa-0008', firmware: '0.3.20', capabilities: ['health.read', 'update.ota'], online: false, connection_peer: 'peer-a', hold: null, needs_recovery: false, identity_sync: 'none', update: null },
    // the device that makes u-user-4 a member of fl-a for a Backend that keeps no membership apart from assignment (`parameters.membership`): a member holds a device of the fleet in the world, so that the cases hold for both kinds
    'dev-m1': { fleet: 'fl-a', role: 'companion', hardware: 'hw-a', assigned: 'u-user-4', fingerprint: 'fp-aaaa-0010', firmware: '0.3.20', capabilities: [], online: true, connection_peer: 'peer-a', hold: null, needs_recovery: false, identity_sync: 'none', update: null },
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
// What some devices last reported, each fact with when (seconds of the world's clock): dev-1 everything, dev-2 some of it, dev-3
// nothing at all, explicitly; a device without the block reported nothing either. The inventory answers these as they are.
Object.assign(WORLD.devices['dev-1'], { telemetry: { name: { value: 'Synthetic node one', reported_at: 999000 }, last_heard_at: 999900, battery: { percent: 87, millivolts: 4012, reported_at: 999800 }, uptime: { seconds: 86400, reported_at: 999800 }, packets: { last_24h: 140, last_7d: 910, total: 12034, counted_at: 999950 } } });
Object.assign(WORLD.devices['dev-2'], { telemetry: { name: null, last_heard_at: 998000, battery: { percent: null, millivolts: 3650, reported_at: 997000 }, uptime: null, packets: { last_24h: 0, last_7d: 12, total: 40, counted_at: 999950 } } });
Object.assign(WORLD.devices['dev-3'], { telemetry: { name: null, last_heard_at: null, battery: null, uptime: null, packets: null } });
Object.assign(WORLD.devices['dev-5'], { telemetry: { name: { value: 'Synthetic east node', reported_at: 999100 }, last_heard_at: 999500, battery: null, uptime: { seconds: 3600, reported_at: 999500 }, packets: null } });
// What the Backend holds of a device and no inventory may show: a secret, a location (consent-controlled elsewhere) and the text
// of a message the device sent. Synthetic, planted so that the validator can tell when one leaks into an answer.
Object.assign(WORLD.devices['dev-1'], { secret: 'PLANTED-SECRET-DEV1-K9Q', location: { latitude: 1.2345678, longitude: 2.3456789 }, message: { text: 'PLANTED-MESSAGE-TEXT-M7X' } });
Object.assign(WORLD.devices['dev-5'], { secret: 'PLANTED-SECRET-DEV5-R2T', location: { latitude: 3.4567891, longitude: 4.5678912 }, message: { text: 'PLANTED-MESSAGE-TEXT-B3Z' } });
// The contents of a packet each heard: never in a live log, a console answer or any other answer.
Object.assign(WORLD.devices['dev-1'], { packet: { raw: 'PLANTED-PACKET-RAW-P6N' } });
Object.assign(WORLD.devices['dev-5'], { packet: { raw: 'PLANTED-PACKET-RAW-Q1W' } });
// Each enrolled device carries the identity it was bound with: its own device id and node key (synthetic, derived from its name).
for (const [id, d] of Object.entries(WORLD.devices)) Object.assign(d, { uid: syntheticUid(id), node_key: syntheticKey(id).public_hex });
// Each device's boot counter as its last hello named it: it counts up at each start, and a reboot is proven by a higher one.
for (const d of Object.values(WORLD.devices)) d.boot = 4;
// The settings the Backend holds of some devices, each key in three states that need not agree: what the Backend last asked for
// (`desired`, with the job that asked), what the device last confirmed in a signed answer (`acknowledged`) and what it last
// reported unsigned (`observed`). On dev-6, a Repeater, some keys agree in all three, some differ, some are null and some were
// never set or reported. dev-1, a Companion, has its user's position stored (planted, the location above): no answer may show
// it. Both hold secrets among their stored settings (planted, not keys of the catalogue): no answer may show them either.
const s3 = (desired, acknowledged, observed) => ({ desired, acknowledged, observed });
Object.assign(WORLD.devices['dev-6'], { config: {
  radio: s3({ value: '869.618,62.5,8,8', set_at: 990000, job_id: 'job-900' }, { value: '869.618,62.5,8,8', at: 990100 }, { value: '869.618,62.5,8,8', reported_at: 999000 }),
  tx: s3({ value: 20, set_at: 995000, job_id: 'job-901' }, { value: 17, at: 990100 }, { value: 17, reported_at: 999000 }),
  af: s3(null, { value: 9, at: 990100 }, { value: 9, reported_at: 999000 }),
  name: s3(null, null, { value: 'Synthetic repeater', reported_at: 999000 }),
  'flood.max': s3({ value: 32, set_at: 990000, job_id: 'job-900' }, { value: 32, at: 990100 }, null),
  'loop.detect': s3(null, null, { value: 'moderate', reported_at: 999000 }),
  lat: s3(null, { value: 10.5, at: 990100 }, { value: 10.5, reported_at: 999000 }),
  lon: s3(null, { value: 20.25, at: 990100 }, { value: 20.25, reported_at: 999000 }),
  'region.default': s3(null, { value: 'north', at: 990100 }, null),
  'power.saving.set': s3(null, { value: false, at: 990100 }, null),
  'wifi.profile.1.pwd': s3(null, null, { value: 'PLANTED-WIFI-PASSWORD-W4K', reported_at: 999000 }),
  'mqtt.profile.1.pwd': s3(null, null, { value: 'PLANTED-BROKER-PASSWORD-Q8M', reported_at: 999000 }),
} });
Object.assign(WORLD.devices['dev-1'], { config: {
  radio: s3(null, { value: '869.618,62.5,8,8', at: 990100 }, { value: '869.618,62.5,8,8', reported_at: 999000 }),
  tx: s3({ value: 22, set_at: 990000, job_id: 'job-902' }, { value: 22, at: 990100 }, { value: 21, reported_at: 999000 }),
  name: s3(null, { value: 'Synthetic node one', at: 990100 }, null),
  lat: s3(null, { value: 1.2345678, at: 990100 }, { value: 1.2345678, reported_at: 999000 }),
  lon: s3(null, { value: 2.3456789, at: 990100 }, { value: 2.3456789, reported_at: 999000 }),
  'channel.key': s3(null, null, { value: 'PLANTED-CHANNEL-KEY-C5V', reported_at: 999000 }),
  'ble.pin': s3(null, null, { value: '123456', reported_at: 999000 }),
} });
// When each device's state began (seconds of the world's clock): every device has been reachable since 990000, except dev-8, which dropped
// off at 995000 and said nothing (an unclean drop). No device has sent a health check yet: none has a `health` block, so each is shown
// with `health: null`.
for (const [id, d] of Object.entries(WORLD.devices)) d.presence = id === 'dev-8' ? { state: 'offline', reason: null, mode: null, since: 995000 } : { state: 'online', reason: null, mode: null, since: 990000 };
