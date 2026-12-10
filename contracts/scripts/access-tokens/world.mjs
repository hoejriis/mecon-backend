// The synthetic world every case starts from (cases/world.json), before a case's own `setup` patch. All ids are made up.
export const WORLD = {
  deployment_id: 'dep-sample-1',
  now: 1000020,
  users: {
    'u-admin': { admin: true, display_name: 'Admin (synthetic)' },
    'u-admin-2': { admin: true, display_name: 'Second admin (synthetic)' },
    'u-owner-a': { display_name: 'Owner A (synthetic)' },
    'u-owner-a2': { display_name: 'Co-owner A (synthetic)' },
    'u-owner-b': { display_name: 'Owner B (synthetic)' },
    'u-user-1': { display_name: 'User 1 (synthetic)' },
    'u-outsider': { display_name: 'Outsider (synthetic)' },
    'u-gone': { disabled: true, display_name: 'Disabled (synthetic)' },
  },
  fleets: {
    'fl-a': { owners: ['u-owner-a', 'u-owner-a2'] },
    'fl-b': { owners: ['u-owner-b'] },
  },
  devices: {
    'dev-1': { fleet: 'fl-a', assigned: 'u-user-1' },
    'dev-2': { fleet: 'fl-a', assigned: null },
    'dev-3': { fleet: 'fl-b', assigned: 'u-owner-b' },
  },
  dfu_jobs: {
    'job-1': { device: 'dev-1', open: true },
    'job-2': { device: 'dev-2', open: true },
    'job-9': { device: 'dev-1', open: false },
  },
};
