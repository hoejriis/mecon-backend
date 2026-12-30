// The synthetic world every case starts from (cases/world.json), before a case's own `setup` patch. All ids, addresses and texts are made up.
export const WORLD = {
  deployment_id: 'dep-sample-1',
  now: 1000000,
  instance: 'peer-a',
  users: {
    'u-admin': { address: 'admin@example.org', admin: true },
    'u-admin2': { address: 'admin2@example.org', admin: true },
    'u-both': { address: 'both@example.org', admin: true },
    'u-owner-a': { address: 'owner-a@example.org' },
    'u-owner-b': { address: 'owner-b@example.org' },
    'u-user-1': { address: 'user-1@example.org' },
    'u-user-2': { address: 'user-2@example.org' },
    'u-user-3': { address: 'user-3@example.org' },
    'u-outsider': { address: 'outsider@example.org' },
    'u-gone': { address: 'gone@example.org', disabled: true, disabled_at: 900000, purge_at: 3492000, revocation_id: 'revocation-w1' },
    'u-gone-admin': { address: 'gone-admin@example.org', admin: true, disabled: true, disabled_at: 900000, purge_at: 3492000, revocation_id: 'revocation-w2' },
  },
  fleets: {
    'fl-a': { name: 'Home', owners: ['u-owner-a'], members: ['u-user-1', 'u-user-2'], sharing_observations: false },
    'fl-b': { name: 'Cabin', owners: ['u-owner-b'], members: ['u-user-3'], sharing_observations: true },
    'fl-c': { name: 'Workshop', owners: ['u-both'], members: [], sharing_observations: false },
  },
  devices: {
    'dev-1': { fleet: 'fl-a', assigned: 'u-user-1' },
    'dev-2': { fleet: 'fl-a', assigned: 'u-user-2' },
    'dev-3': { fleet: 'fl-a', assigned: 'u-user-1' },
    'dev-4': { fleet: 'fl-b', assigned: 'u-user-3' },
    'dev-5': { fleet: 'fl-c', assigned: 'u-both' },
  },
  messages: [
    { id: 'msg-1', owner: 'u-user-1', text: 'PRIVATE-NOTE-ALPHA-7' },
    { id: 'msg-2', owner: 'u-user-2', text: 'PRIVATE-NOTE-BRAVO-8' },
    { id: 'msg-3', owner: 'u-owner-a', text: 'PRIVATE-NOTE-CHARLIE-9' },
    { id: 'msg-4', owner: 'u-gone', text: 'PRIVATE-NOTE-DELTA-5' },
    { id: 'msg-5', owner: 'u-user-2', text: 'PRIVATE-NOTE-ECHO-3' },
  ],
  observations: [{ id: 'obs-1', source: 'src-1' }, { id: 'obs-2', source: 'src-2' }],
  sources: {
    'src-1': { name: 'Public feed A', state: 'active', last_seen_at: 999000 },
    'src-2': { name: 'Public feed B', state: 'active', last_seen_at: 992000 },
    'src-3': { name: 'Public feed C', state: 'paused', last_seen_at: 990000 },
    'src-4': { name: 'Public feed D', state: 'active', last_seen_at: null },
  },
  nodes: {
    'node-1': { kind: 'backend', instance: 'peer-a', label: 'Backend one', connectivity: 'connected', version: '0.9.0', last_report_at: 999900, admin_state: 'in_service', serves: ['fl-a'] },
    'node-2': { kind: 'backend', instance: 'peer-b', label: 'Backend two', connectivity: 'connected', version: '0.9.0', last_report_at: 999950, admin_state: 'in_service', serves: ['fl-b', 'fl-c'] },
    'node-3': { kind: 'broker', label: 'Broker primary', role: 'primary', connectivity: 'connected', version: '2.0.0', last_report_at: 999990, admin_state: 'in_service', serves: [], credential_set: true, rotated_at: 500000, devices: { online: 3, unknown: 1, offline: 2 } },
    'node-4': { kind: 'broker', label: 'Broker secondary', role: 'secondary', connectivity: 'unreachable', version: '2.0.0', last_report_at: 900000, admin_state: 'in_service', serves: [], credential_set: true, rotated_at: 500000, devices: { online: 0, unknown: 0, offline: 5 } },
    'node-5': { kind: 'connector', label: 'Connector one', connectivity: 'connected', version: '0.4.0', last_report_at: 990000, admin_state: 'in_service', serves: ['fl-a'], credential_set: true, rotated_at: 400000 },
    'node-6': { kind: 'proxy', label: 'Proxy one', connectivity: 'connected', version: '0.2.0', last_report_at: 999500, admin_state: 'in_service', serves: [], credential_set: true, rotated_at: 450000, tunnel: 'registered', routes: 6 },
    'node-7': { kind: 'connector', label: 'Connector two', connectivity: 'unknown', version: '0.4.0', last_report_at: null, admin_state: 'in_service', serves: [], credential_set: false },
  },
  peers: {
    'peer-a': { state: 'active', last_converged_at: 999990 },
    'peer-b': { state: 'active', last_converged_at: 999000 },
    'peer-c': { state: 'active', last_converged_at: 990000 },
  },
  backup: { enabled: true, interval_hours: 24, last_run_at: 900000, last_result: 'succeeded', running: false, offhost_set: true },
  retention: { observations_days: 365, coverage_days: 365 },
  log: {
    core: {
      up: true, started_at: 990000, held_from: 990000, through: 1000000,
      events: [
        { ts: 999000.25, level: 'info', logger: 'core.jobs', msg: 'device dev-1 is online at broker node-3', fields: { device: 'dev-1', state: 'online', broker: 'node-3' } },
        { ts: 999100, level: 'info', logger: 'core.jobs', msg: 'job job-1 is dispatched', fields: { job: 'job-1', device: 'dev-1', state: 'dispatched', request_id: 'req-7' } },
        { ts: 999300, level: 'warn', logger: 'core.broker', msg: 'broker node-4 lost', fields: { broker: 'node-4' } },
      ],
    },
    facade: {
      up: true, started_at: 995000, held_from: 995000, through: 1000000,
      events: [
        { ts: 999100.5, level: 'warn', logger: 'facade.core', msg: 'core dispatchJob failed: ReadTimeout', fields: { operation: 'dispatchJob', request_id: 'req-7' } },
        { ts: 999300, level: 'error', logger: 'facade.http', msg: 'unhandled error in listDevices', fields: { exc_type: 'KeyError' } },
      ],
    },
  },
  diagnostics: {
    'u-user-1': [
      { id: 'dia-3-0', received_at: 999400, at: '1970-01-12T13:35:00.250Z', kind: 'phase', path: '/conversations', status: null, duration_ms: 2400, error_class: null, request_id: null, app_version: '1.4.0', app_build: '210' },
      { id: 'dia-3-1', received_at: 999400, at: '1970-01-12T13:35:01.000Z', kind: 'request', path: '/conversations/{id}', status: 200, duration_ms: 1900, error_class: null, request_id: '00000000-0000-4000-8000-000000000007', app_version: '1.4.0', app_build: '210' },
      { id: 'dia-5-0', received_at: 999500, at: '1970-01-12T13:30:00.000Z', kind: 'error', path: '/devices', status: 503, duration_ms: 5000, error_class: 'TimeoutError', request_id: '00000000-0000-4000-8000-000000000008', app_version: '1.4.0', app_build: '210' },
    ],
    'u-user-2': [
      { id: 'dia-4-0', received_at: 999450, at: '1970-01-12T13:36:00.000Z', kind: 'stall', path: '/map', status: null, duration_ms: 700, error_class: null, request_id: null, app_version: '1.3.9', app_build: '204' },
    ],
  },
  secrets: {
    'backup.offhost_credential': 'SYNTHETIC-OFFHOST-CREDENTIAL-1',
    'node-3.credential': 'SYNTHETIC-BROKER-CREDENTIAL-2',
    'node-4.credential': 'SYNTHETIC-BROKER-CREDENTIAL-3',
    'node-6.credential': 'SYNTHETIC-PROXY-CREDENTIAL-4',
  },
};
