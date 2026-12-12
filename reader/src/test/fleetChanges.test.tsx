import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { createApiClient } from '../api/client';
import { DM_BASE, type DmCapabilities, type DmDevice, type DmDeviceCapabilities, type DmFleetSummary, type DmJob, type DmPreview } from '../api/deviceManagement';
import { AuthContext, type AuthValue } from '../auth/AuthContext';
import { Shell } from '../App';
import { formatBackendTime } from '../fleet/inventory';
import { JOB_LONG_POLL_MAX_MS, JOB_LONG_POLL_MIN_MS, JOB_POLL_LIMIT_MS, JOB_POLL_MS, JOB_POLL_SLOW_MS } from '../fleet/reads';
import device from '../../../contracts/device-management/v1/fixtures/device.json';
import previewAssign from '../../../contracts/device-management/v1/fixtures/preview-assign.json';
import previewUpdate from '../../../contracts/device-management/v1/fixtures/preview-update.json';
import releases from '../../../contracts/device-management/v1/fixtures/releases.json';
import fleetInventory from '../../../contracts/device-management/v1/fixtures/fleet-inventory.json';
import previewOffer from '../../../contracts/device-management/v1/fixtures/preview-offer.json';
import applyOffer from '../../../contracts/device-management/v1/fixtures/apply-offer.json';
import { createBackend, json, sessionWith, type Backend } from './backend';

/*
 * The device page's changes (Fleet workspace): assign, unassign and a firmware update, each a
 * preview, an explicit confirmation and one apply, then its job followed; a stale preview offers a
 * fresh one and never applies; each section's refusal is its own.
 */

type Op = DmDeviceCapabilities['operations'][number];
const op = (operation: Op['operation'], availability: Op['availability'] = 'available', allowed = true, reason?: string): Op =>
  ({ operation, allowed, availability, ...(reason ? { reason } : {}) }) as Op;
const ALL_OPS = [op('device.read'), op('health.read'), op('audit.read'), op('releases.list'), op('firmware.update'), op('device.assign'), op('device.unassign')];
const DOWNGRADE = { name: 'downgrade', state: 'not_enabled', reason: 'Installing an older release is not enabled in this version.' } as const;

const devCaps = (operations: Op[] = ALL_OPS, needs_recovery = false): DmDeviceCapabilities =>
  ({ device_id: 'dev-1', fleet_id: 'fl-a', role: 'companion', principals: ['fleet_owner'], needs_recovery, operations }) as DmDeviceCapabilities;
const capsOf = (devices: DmDeviceCapabilities[], features: DmCapabilities['features'] = [DOWNGRADE]): DmCapabilities =>
  ({
    contract: 'mecon-device-management/1.0.0-draft.5',
    caller: { user_id: 'u-owner-a', is_admin: false, owned_fleets: ['fl-a'] },
    features,
    devices,
  }) as DmCapabilities;
const view = (over: Partial<DmDevice> = {}): DmDevice => ({ ...(device as unknown as DmDevice), assigned_user_id: null, ...over });

const T0 = 1_000_000;
function job(id: string, over: Partial<DmJob> = {}): DmJob {
  return {
    id,
    operation: 'device.assign',
    device_id: 'dev-1',
    fleet_id: 'fl-a',
    state: 'accepted',
    created_at: T0,
    updated_at: T0,
    expires_at: T0 + 604800,
    peer_id: 'peer-a',
    caller_id: 'u-owner-a',
    outcome: null,
    cancel_requested_at: null,
    args: {},
    ...over,
  } as DmJob;
}
const outcome = (reason: NonNullable<DmJob['outcome']>['reason'], atS = T0 + 30) => ({ reason, device_status: null, at: atS });
const updateJob = (id: string, state: DmJob['state'], phase: string, percent: number | null = null, over: Partial<DmJob> = {}) =>
  job(id, {
    operation: 'firmware.update',
    state,
    args: { release_id: 'rel-3' },
    update: { release_id: 'rel-3', from_version: '0.3.20', to_version: '0.3.21', method: 'ota', phase, percent, recovery: null },
    ...over,
  } as Partial<DmJob>);
const applied = (j: DmJob, device_rev = 1, status = 202) => json({ preview_id: 'prv-1', device_rev, audit_id: 'aud-1', job: j }, status);
const err = (status: number, code: string, message: string, request_id = 'req-7') => json({ code, message, request_id, retryable: false }, status);
const t = formatBackendTime;
const assignPreview = (over: Partial<DmPreview['change']> = {}, rev = 0) =>
  ({ ...(previewAssign as DmPreview), device_id: 'dev-1', device_rev: rev, change: { ...previewAssign.change, ...over } }) as DmPreview;

const route = (b: Backend, method: string, path: string, ...r: Array<() => Response>) => b.on(`${method} ${DM_BASE}${path}`, ...r);

function backend(opts: { caps?: DmCapabilities; device?: DmDevice; devices?: DmDevice[] } = {}): Backend {
  const b = createBackend();
  route(b, 'GET', '/fleets', () => new Response('Not Found', { status: 404 }));
  route(b, 'GET', '/capabilities', json(opts.caps ?? capsOf([devCaps()])));
  route(b, 'GET', '/devices/dev-1', ...(opts.devices ?? [opts.device ?? view()]).map((d) => json(d)));
  route(b, 'GET', '/jobs?device_id=dev-1', json({ jobs: [] }));
  route(b, 'GET', '/audit?device_id=dev-1', json({ entries: [] }));
  route(b, 'GET', '/devices/dev-1/releases', json(releases));
  return b;
}

function mount(b: Backend, path = '/fleet/d/dev-1') {
  const session = sessionWith({ fleet: 'available', admin: 'unavailable' } as never);
  const api = createApiClient({ fetchImpl: b.fetchMock as unknown as typeof fetch, initialCapabilities: session.capabilities });
  const value = {
    status: 'signedIn',
    session,
    devices: { status: 'idle' },
    api,
    refreshSession: async () => null,
    loadDevices: async () => {},
  } as unknown as AuthValue;
  vi.stubGlobal('fetch', b.fetchMock);
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AuthContext.Provider value={value}>
        <Shell />
      </AuthContext.Provider>
    </MemoryRouter>,
  );
}

const settle = async (ms = 0) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};
const region = (name: string) => within(screen.getByRole('region', { name }));
const count = (b: Backend, key: string) => b.count(`${key.split(' ')[0]} ${DM_BASE}${key.split(' ')[1]}`);
const calls = (b: Backend, key: string) => b.callsTo(`${key.split(' ')[0]} ${DM_BASE}${key.split(' ')[1]}`);
const jobsList = () => within(screen.getByRole('list', { name: 'Jobs' }));

const PREVIEWS = 'POST /devices/dev-1/previews';
const APPLY = 'POST /previews/prv-1/apply';

async function typeAccount(id: string) {
  fireEvent.change(region('Assignment').getByRole('textbox', { name: 'Account id' }), { target: { value: id } });
  await settle();
}
async function chooseRelease(version: RegExp) {
  fireEvent.click(region('Firmware update').getByRole('button', { name: 'Show the releases' }));
  await settle();
  fireEvent.click(region('Firmware update').getByRole('radio', { name: version }));
  await settle();
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('device page: assignment', () => {
  it('assigns through a preview, a confirmation and one apply, then follows the identity job into the job history', async () => {
    const b = backend({ devices: [view(), view({ assigned_user_id: 'u-user-1', identity_sync: 'pending', device_rev: 1 })] });
    const entry = { id: 'aud-5', at: T0, actor_id: 'u-owner-a', action: 'device_assigned', device_id: 'dev-1', fleet_id: 'fl-a', job_id: 'job-1', target_user_id: 'u-user-1', request_id: 'req-5' };
    route(b, 'GET', '/audit?device_id=dev-1', json({ entries: [] }), json({ entries: [entry] }));
    route(b, 'POST', '/devices/dev-1/previews', json(assignPreview()));
    route(b, 'POST', '/previews/prv-1/apply', applied(job('job-1', { args: { user_id: 'u-user-1' } })));
    route(
      b,
      'GET',
      '/jobs/job-1',
      json(job('job-1', { state: 'dispatched', updated_at: T0 + 5 })),
      json(job('job-1', { state: 'succeeded', updated_at: T0 + 30, outcome: outcome('device_final') })),
    );
    mount(b);
    await settle();
    expect(region('Assignment').getByText('Assigned to: Nobody.')).toBeInTheDocument();
    expect(region('Assignment').getByText(/This version of the device management contract lists no accounts of a fleet, so the account id is typed: the id of an owner or member of this fleet \(yours is u-owner-a\)\./)).toBeInTheDocument();
    const previewButton = () => region('Assignment').getByRole('button', { name: 'Preview the assignment' });
    // Nothing to preview until the account id is one.
    expect(previewButton()).toBeDisabled();
    await typeAccount('..');
    expect(region('Assignment').getByText('An account id is 1 to 64 letters, digits, dots, hyphens or underscores.')).toBeInTheDocument();
    expect(previewButton()).toBeDisabled();
    await typeAccount('u-user-1');
    fireEvent.click(previewButton());
    await settle();
    expect(calls(b, PREVIEWS).map((c) => JSON.parse(c.body!))).toEqual([{ operation: 'device.assign', user_id: 'u-user-1' }]);
    expect(calls(b, PREVIEWS)[0]!.headers.get('Idempotency-Key')).toBeNull();
    const shown = within(region('Assignment').getByRole('list', { name: 'What changes' }));
    expect(shown.getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Assigned now Nobody',
      'Assigned after u-user-1',
      'Access revoked for Nobody',
      'Device-side step A job gives the device its identity; the Backend applies the change at once',
    ]);
    expect(region('Assignment').getByText(`Preview prv-1 for device revision 0; it lapses at ${t(T0 + 300)}. A preview changes nothing.`)).toBeInTheDocument();
    // The preview alone applies nothing, however long the page waits.
    await settle(JOB_POLL_MS * 3);
    expect(count(b, APPLY)).toBe(0);

    fireEvent.click(within(screen.getByRole('group', { name: 'Confirm the assignment' })).getByRole('button', { name: 'Apply the assignment' }));
    await settle();
    expect(count(b, APPLY)).toBe(1);
    const apply = calls(b, APPLY)[0]!;
    expect(JSON.parse(apply.body!)).toEqual({ confirm_token: previewAssign.confirm_token });
    expect(apply.headers.get('Idempotency-Key')).toMatch(/^dm-/);
    expect(region('Assignment').getByText('Assignment job-1: Accepted by the Backend, not yet sent to the device.')).toBeInTheDocument();
    expect(region('Assignment').getByText(/The assignment is in force in the Backend; this job is the device-side step/)).toBeInTheDocument();
    expect(jobsList().getByText('Assignment job-1')).toBeInTheDocument();
    // Right after the apply the whole page reads the device again: the header list and the audit.
    expect(count(b, 'GET /devices/dev-1')).toBe(2);
    const header = within(screen.getByRole('list', { name: 'Device' }));
    expect(header.getByText('u-user-1')).toBeInTheDocument();
    expect(header.getByText('pending')).toBeInTheDocument();
    expect(header.queryByText('Nobody')).toBeNull();
    expect(region('Assignment').getByText('Assigned to: u-user-1.')).toBeInTheDocument();
    expect(count(b, 'GET /audit?device_id=dev-1')).toBe(2);
    expect(
      within(region('Audit').getByRole('list', { name: 'Audit entries' })).getByText('Device assigned', { exact: false }),
    ).toBeInTheDocument();

    await settle(JOB_POLL_MS);
    expect(region('Assignment').getByText('Assignment job-1: Sent to the device, no answer yet. Sent is not done.')).toBeInTheDocument();
    expect(region('Assignment').queryByText(/Succeeded/)).toBeNull();
    await settle(JOB_POLL_MS);
    expect(region('Assignment').getByText(`Assignment job-1: Succeeded at ${t(T0 + 30)}.`)).toBeInTheDocument();
    expect(within(jobsList().getByText('Assignment job-1').closest('li')!).getByText(/· Succeeded$/)).toBeInTheDocument();
    // The job's end reads the device and the audit again too; assigned, so the next change offered is an unassignment.
    expect(count(b, 'GET /devices/dev-1')).toBe(3);
    expect(count(b, 'GET /audit?device_id=dev-1')).toBe(3);
    expect(region('Assignment').getByText('Assigned to: u-user-1.')).toBeInTheDocument();
    expect(region('Assignment').getByText('The device is assigned to u-user-1. To give it to another account, unassign it first.')).toBeInTheDocument();
    expect(region('Assignment').queryByRole('button', { name: 'Preview the assignment' })).toBeNull();
    expect(region('Assignment').getByRole('button', { name: 'Preview the unassignment' })).toBeInTheDocument();
    expect(count(b, APPLY)).toBe(1);
  });

  it('an apply answered with no job says it was applied and follows nothing', async () => {
    const b = backend({ device: view({ assigned_user_id: 'u-user-1' }) });
    route(b, 'POST', '/devices/dev-1/previews', json(assignPreview({ assigned_user_before: 'u-user-1', assigned_user_after: null, authorization_revoked_for: ['u-user-1'] }, 0)));
    route(b, 'POST', '/previews/prv-1/apply', json({ preview_id: 'prv-1', device_rev: 1, audit_id: 'aud-1', job: null }, 200));
    mount(b);
    await settle();
    fireEvent.click(region('Assignment').getByRole('button', { name: 'Preview the unassignment' }));
    await settle();
    fireEvent.click(region('Assignment').getByRole('button', { name: 'Apply the unassignment' }));
    await settle(JOB_POLL_MS * 2);
    expect(count(b, APPLY)).toBe(1);
    expect(region('Assignment').getByText('Applied. The Backend made this change when it was applied; there is no job to follow.')).toBeInTheDocument();
    expect(b.count('GET ' + DM_BASE + '/jobs/null')).toBe(0);
  });

  it('unassigns the same way, naming whose access it revokes', async () => {
    const b = backend({ device: view({ assigned_user_id: 'u-user-1' }) });
    route(b, 'POST', '/devices/dev-1/previews', json(assignPreview({ assigned_user_before: 'u-user-1', assigned_user_after: null, authorization_revoked_for: ['u-user-1'] }, 0)));
    route(b, 'POST', '/previews/prv-1/apply', applied(job('job-2', { operation: 'device.unassign' })));
    route(b, 'GET', '/jobs/job-2', json(job('job-2', { operation: 'device.unassign', state: 'dispatched' })));
    mount(b);
    await settle();
    expect(region('Assignment').getByText('The device is assigned to u-user-1. To give it to another account, unassign it first.')).toBeInTheDocument();
    fireEvent.click(region('Assignment').getByRole('button', { name: 'Preview the unassignment' }));
    await settle();
    expect(JSON.parse(calls(b, PREVIEWS)[0]!.body!)).toEqual({ operation: 'device.unassign' });
    expect(region('Assignment').getByText('Access revoked for')).toBeInTheDocument();
    expect(within(region('Assignment').getByRole('list', { name: 'What changes' })).getAllByRole('listitem').map((li) => li.textContent)).toContain(
      'Access revoked for u-user-1',
    );
    expect(count(b, APPLY)).toBe(0);
    fireEvent.click(region('Assignment').getByRole('button', { name: 'Apply the unassignment' }));
    await settle();
    expect(count(b, APPLY)).toBe(1);
    expect(region('Assignment').getByText('Unassignment job-2: Accepted by the Backend, not yet sent to the device.')).toBeInTheDocument();
    expect(region('Assignment').getByText(/The unassignment is in force in the Backend/)).toBeInTheDocument();
  });

  it('offers neither Assign nor Unassign while the assignee is not known', async () => {
    const b = backend();
    route(b, 'GET', '/devices/dev-1', err(503, 'unavailable', 'Device read busy'));
    mount(b);
    await settle();
    expect(region('Assignment').getByText('Who the device is assigned to is not known: the device could not be read.')).toBeInTheDocument();
    expect(region('Assignment').getAllByText('No change of assignment is offered while the assignee is not known.')).toHaveLength(2);
    expect(region('Assignment').queryByRole('button')).toBeNull();
    expect(region('Assignment').queryByRole('textbox')).toBeNull();
  });

  it('on the inventory path, an applied assignment shows in the device list at once', async () => {
    const b = createBackend();
    const fleet: DmFleetSummary = { fleet_id: 'fl-a', name: 'North fleet', device_count: 1, owner_count: 1, health_policy: { every_s: 86400 } };
    const item = { ...fleetInventory.items[0], assigned_user_id: null, device_rev: 0 };
    route(b, 'GET', '/fleets', json({ items: [fleet] }));
    route(b, 'GET', '/fleets/fl-a/devices?limit=200', json({ items: [item], next_cursor: null }));
    route(b, 'GET', '/capabilities?device_id=dev-1', json(capsOf([devCaps()])));
    route(b, 'GET', '/jobs?device_id=dev-1', json({ jobs: [] }));
    route(b, 'GET', '/audit?device_id=dev-1', json({ entries: [] }));
    route(b, 'GET', '/devices/dev-1', json(view({ assigned_user_id: 'u-user-1', device_rev: 1 })));
    route(b, 'POST', '/devices/dev-1/previews', json(assignPreview()));
    route(b, 'POST', '/previews/prv-1/apply', applied(job('job-1')));
    route(b, 'GET', '/jobs/job-1', json(job('job-1', { state: 'dispatched' })));
    mount(b);
    await settle();
    expect(within(screen.getByRole('list', { name: 'Device' })).getByText('Nobody')).toBeInTheDocument();
    await typeAccount('u-user-1');
    fireEvent.click(region('Assignment').getByRole('button', { name: 'Preview the assignment' }));
    await settle();
    fireEvent.click(region('Assignment').getByRole('button', { name: 'Apply the assignment' }));
    await settle();
    expect(count(b, 'GET /devices/dev-1')).toBe(1);
    expect(within(screen.getByRole('list', { name: 'Device' })).getByText('u-user-1')).toBeInTheDocument();
    expect(within(screen.getByRole('list', { name: 'Device' })).getByText('1')).toBeInTheDocument();
  });

  it('discarding a preview applies nothing', async () => {
    const b = backend();
    route(b, 'POST', '/devices/dev-1/previews', json(assignPreview()));
    mount(b);
    await settle();
    await typeAccount('u-user-1');
    fireEvent.click(region('Assignment').getByRole('button', { name: 'Preview the assignment' }));
    await settle();
    fireEvent.click(within(screen.getByRole('group', { name: 'Confirm the assignment' })).getByRole('button', { name: 'Discard' }));
    await settle(JOB_POLL_MS);
    expect(count(b, APPLY)).toBe(0);
    expect(region('Assignment').getByRole('button', { name: 'Preview the assignment' })).toBeInTheDocument();
  });

  it('a double press gives one preview and one apply', async () => {
    const b = backend();
    route(b, 'POST', '/devices/dev-1/previews', json(assignPreview()));
    route(b, 'POST', '/previews/prv-1/apply', applied(job('job-1')));
    route(b, 'GET', '/jobs/job-1', json(job('job-1', { state: 'dispatched' })));
    mount(b);
    await settle();
    await typeAccount('u-user-1');
    // Two presses before the page renders again: the second lands on the same button.
    const previewButton = region('Assignment').getByRole('button', { name: 'Preview the assignment' });
    act(() => {
      previewButton.click();
      previewButton.click();
    });
    await settle();
    expect(count(b, PREVIEWS)).toBe(1);
    const yes = region('Assignment').getByRole('button', { name: 'Apply the assignment' });
    act(() => {
      yes.click();
      yes.click();
    });
    await settle();
    expect(count(b, APPLY)).toBe(1);
  });

  it('an apply whose outcome is unknown is never shown as done, and checking again sends the same key', async () => {
    const b = backend();
    route(b, 'POST', '/devices/dev-1/previews', json(assignPreview()));
    route(b, 'POST', '/previews/prv-1/apply', () => new Response('Bad Gateway', { status: 502 }), applied(job('job-1'), 1, 200));
    route(b, 'GET', '/jobs/job-1', json(job('job-1', { state: 'dispatched' })));
    mount(b);
    await settle();
    await typeAccount('u-user-1');
    fireEvent.click(region('Assignment').getByRole('button', { name: 'Preview the assignment' }));
    await settle();
    fireEvent.click(region('Assignment').getByRole('button', { name: 'Apply the assignment' }));
    await settle();
    expect(region('Assignment').getByText(/It is not known whether the Backend applied the assignment/)).toBeInTheDocument();
    expect(region('Assignment').queryByText(/Assignment job-1/)).toBeNull();
    await settle(JOB_POLL_MS * 3);
    expect(count(b, APPLY)).toBe(1);
    fireEvent.click(region('Assignment').getByRole('button', { name: 'Check again' }));
    await settle();
    const keys = calls(b, APPLY).map((c) => c.headers.get('Idempotency-Key'));
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
    expect(region('Assignment').getByText('The Backend had applied this already; this is its first answer.')).toBeInTheDocument();
    expect(region('Assignment').getByText('Assignment job-1: Accepted by the Backend, not yet sent to the device.')).toBeInTheDocument();
  });
});

describe('device page: a stale preview', () => {
  it('an apply answered stale offers a fresh preview and never applies on its own', async () => {
    const b = backend();
    route(b, 'POST', '/devices/dev-1/previews', json(assignPreview()), json({ ...assignPreview({}, 1), preview_id: 'prv-2' }));
    route(b, 'POST', '/previews/prv-1/apply', err(409, 'stale_preview', 'The device changed', 'req-21'));
    route(b, 'POST', '/previews/prv-2/apply', applied(job('job-3')));
    route(b, 'GET', '/jobs/job-3', json(job('job-3', { state: 'dispatched' })));
    mount(b);
    await settle();
    await typeAccount('u-user-1');
    fireEvent.click(region('Assignment').getByRole('button', { name: 'Preview the assignment' }));
    await settle();
    fireEvent.click(region('Assignment').getByRole('button', { name: 'Apply the assignment' }));
    await settle();
    expect(region('Assignment').getByText('The preview is stale (stale_preview): The device changed (request ID req-21). Nothing was applied.')).toBeInTheDocument();
    expect(region('Assignment').queryByRole('button', { name: /Apply/ })).toBeNull();
    await settle(JOB_POLL_MS * 5);
    expect(count(b, APPLY)).toBe(1);
    expect(count(b, PREVIEWS)).toBe(1);
    fireEvent.click(region('Assignment').getByRole('button', { name: 'Make a fresh preview' }));
    await settle();
    expect(calls(b, PREVIEWS).map((c) => JSON.parse(c.body!))).toEqual([
      { operation: 'device.assign', user_id: 'u-user-1' },
      { operation: 'device.assign', user_id: 'u-user-1' },
    ]);
    expect(region('Assignment').getByText(/Preview prv-2 for device revision 1/)).toBeInTheDocument();
    // The fresh preview also waits for its own confirmation.
    await settle(JOB_POLL_MS * 3);
    expect(count(b, 'POST /previews/prv-2/apply')).toBe(0);
    fireEvent.click(region('Assignment').getByRole('button', { name: 'Apply the assignment' }));
    await settle();
    expect(count(b, 'POST /previews/prv-2/apply')).toBe(1);
    expect(calls(b, 'POST /previews/prv-2/apply')[0]!.headers.get('Idempotency-Key')).not.toBe(calls(b, APPLY)[0]!.headers.get('Idempotency-Key'));
  });

  it('a preview made before another change moved the device revision is stale, with no Apply', async () => {
    const b = backend();
    route(b, 'POST', '/devices/dev-1/previews', json(previewUpdate), json(assignPreview()));
    route(b, 'POST', '/previews/prv-1/apply', applied(job('job-1'), 1));
    route(b, 'GET', '/jobs/job-1', json(job('job-1', { state: 'dispatched' })));
    mount(b);
    await settle();
    await chooseRelease(/^0\.3\.21/);
    fireEvent.click(region('Firmware update').getByRole('button', { name: 'Preview the update' }));
    await settle();
    expect(region('Firmware update').getByRole('button', { name: 'Apply the update' })).toBeInTheDocument();
    await typeAccount('u-user-1');
    fireEvent.click(region('Assignment').getByRole('button', { name: 'Preview the assignment' }));
    await settle();
    fireEvent.click(region('Assignment').getByRole('button', { name: 'Apply the assignment' }));
    await settle();
    expect(count(b, APPLY)).toBe(1);
    expect(region('Firmware update').getByText('This preview is stale: the device changed since it was made (revision 0, now 1). Nothing was applied.')).toBeInTheDocument();
    expect(region('Firmware update').queryByRole('button', { name: 'Apply the update' })).toBeNull();
    expect(region('Firmware update').getByRole('button', { name: 'Make a fresh preview' })).toBeInTheDocument();
    await settle(JOB_POLL_MS * 3);
    expect(count(b, APPLY)).toBe(1);
  });
});

describe('device page: firmware update', () => {
  // Issue #526: an update over the air takes about 17 minutes on a Companion; a 2-minute follow called most of it "not known".
  const applyLongUpdate = async (b: Backend) => {
    route(b, 'POST', '/devices/dev-1/previews', json(previewUpdate));
    route(b, 'POST', '/previews/prv-1/apply', applied(updateJob('job-5', 'accepted', 'queued')));
    route(b, 'GET', '/jobs/job-5', json(updateJob('job-5', 'running', 'transferring', 40, { updated_at: T0 + 4 })));
    mount(b);
    await settle();
    fireEvent.click(region('Firmware update').getByRole('button', { name: 'Show the releases' }));
    await settle();
    fireEvent.click(region('Firmware update').getByRole('radio', { name: /0\.3\.21/ }));
    fireEvent.click(region('Firmware update').getByRole('button', { name: 'Preview the update' }));
    await settle();
    fireEvent.click(within(screen.getByRole('group', { name: 'Confirm the update' })).getByRole('button', { name: 'Apply the update' }));
    await settle();
  };
  it('follows a 17-minute update to its end on its own, never "not known" while it runs, and polls lightly', async () => {
    const b = backend();
    await applyLongUpdate(b);
    const fw = () => region('Firmware update');
    await settle(17 * 60_000);
    expect(fw().getByText('Firmware update job-5: The device is working on it, no result yet.')).toBeInTheDocument();
    expect(fw().queryByText(/not known/)).toBeNull();
    expect(fw().queryByRole('button', { name: 'Look again' })).toBeNull();
    // 3 s for the first minute, then every 15 s: about 84 reads in 17 minutes, not 340.
    expect(count(b, 'GET /jobs/job-5')).toBeLessThanOrEqual(60_000 / JOB_POLL_MS + (16 * 60_000) / JOB_POLL_SLOW_MS + 2);
    route(b, 'GET', '/jobs/job-5', json(updateJob('job-5', 'succeeded', 'confirmed', null, { updated_at: T0 + 1020, outcome: outcome('device_final', T0 + 1020) })));
    await settle(JOB_POLL_SLOW_MS);
    expect(fw().getByText(`Firmware update job-5: Succeeded at ${t(T0 + 1020)}.`)).toBeInTheDocument();
  });
  it('says "not known" only once the long follow is spent, and still offers Look again', async () => {
    const b = backend();
    await applyLongUpdate(b);
    await settle(JOB_POLL_LIMIT_MS + JOB_POLL_MS);
    expect(region('Firmware update').queryByText(/not known/)).toBeNull();
    await settle(JOB_LONG_POLL_MIN_MS);
    expect(region('Firmware update').getByText(/not known/)).toBeInTheDocument();
    expect(region('Firmware update').getByRole('button', { name: 'Look again' })).toBeInTheDocument();
  });
  const setVisibility = (v: 'hidden' | 'visible') => {
    Object.defineProperty(document, 'visibilityState', { value: v, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  };
  afterEach(() => Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true }));
  it('reads a spent follow again when the page is shown, and settles on the outcome without Look again', async () => {
    const b = backend();
    await applyLongUpdate(b);
    await settle(JOB_LONG_POLL_MAX_MS + JOB_POLL_SLOW_MS * 2);
    expect(region('Firmware update').getByText(/not known/)).toBeInTheDocument();
    const polled = count(b, 'GET /jobs/job-5');
    route(b, 'GET', '/jobs/job-5', json(updateJob('job-5', 'succeeded', 'confirmed', null, { updated_at: T0 + 1020, outcome: outcome('device_final', T0 + 1020) })));
    setVisibility('hidden');
    await settle(JOB_POLL_SLOW_MS);
    expect(count(b, 'GET /jobs/job-5')).toBe(polled);
    setVisibility('visible');
    await settle();
    expect(count(b, 'GET /jobs/job-5')).toBe(polled + 1);
    expect(region('Firmware update').getByText(`Firmware update job-5: Succeeded at ${t(T0 + 1020)}.`)).toBeInTheDocument();
    expect(region('Firmware update').queryByText(/not known/)).toBeNull();
    // Shown once more: the job has settled, so nothing is read again.
    setVisibility('hidden');
    setVisibility('visible');
    await settle(JOB_POLL_SLOW_MS * 2);
    expect(count(b, 'GET /jobs/job-5')).toBe(polled + 1);
  });
  it('follows a still-open job on when the page is shown after the follow was spent', async () => {
    const b = backend();
    await applyLongUpdate(b);
    await settle(JOB_LONG_POLL_MAX_MS + JOB_POLL_SLOW_MS * 2);
    const polled = count(b, 'GET /jobs/job-5');
    setVisibility('hidden');
    setVisibility('visible');
    await settle();
    expect(count(b, 'GET /jobs/job-5')).toBe(polled + 1);
    expect(region('Firmware update').queryByText(/not known/)).toBeNull();
    expect(region('Firmware update').getByText('Firmware update job-5: The device is working on it, no result yet.')).toBeInTheDocument();
    await settle(JOB_POLL_MS * 3);
    expect(count(b, 'GET /jobs/job-5')).toBe(polled + 4);
  });
  it('offers only newer releases, then previews, applies once and follows the phases to the confirming hello', async () => {
    const b = backend();
    route(b, 'POST', '/devices/dev-1/previews', json(previewUpdate));
    route(b, 'POST', '/previews/prv-1/apply', applied(updateJob('job-5', 'accepted', 'queued')));
    route(
      b,
      'GET',
      '/jobs/job-5',
      json(updateJob('job-5', 'dispatched', 'offered', null, { updated_at: T0 + 2 })),
      json(updateJob('job-5', 'running', 'transferring', 40, { updated_at: T0 + 4 })),
      json(updateJob('job-5', 'running', 'rebooting', null, { updated_at: T0 + 6 })),
      json(updateJob('job-5', 'running', 'installed_pending_hello', null, { updated_at: T0 + 8 })),
      json(updateJob('job-5', 'succeeded', 'confirmed', null, { updated_at: T0 + 30, outcome: outcome('device_final') })),
    );
    mount(b);
    await settle();
    expect(count(b, 'GET /devices/dev-1/releases')).toBe(0);
    fireEvent.click(region('Firmware update').getByRole('button', { name: 'Show the releases' }));
    await settle();
    expect(count(b, 'GET /devices/dev-1/releases')).toBe(1);
    // Newest first; the release it runs and the older one are not offered.
    expect(region('Firmware update').getAllByRole('radio').map((r) => (r as HTMLInputElement).value)).toEqual(['rel-8', 'rel-3']);
    expect(region('Firmware update').queryByRole('radio', { name: /0\.3\.19|0\.3\.20/ })).toBeNull();
    expect(
      region('Firmware update').getByText(
        '2 releases are not offered: the one the device runs, or an older one. Installing an older release is not enabled in this version.',
      ),
    ).toBeInTheDocument();
    expect(region('Firmware update').getByRole('button', { name: 'Preview the update' })).toBeDisabled();
    fireEvent.click(region('Firmware update').getByRole('radio', { name: /^0\.3\.21/ }));
    await settle();
    fireEvent.change(region('Firmware update').getByRole('combobox', { name: /Method/ }), { target: { value: 'ota' } });
    fireEvent.click(region('Firmware update').getByRole('button', { name: 'Preview the update' }));
    await settle();
    expect(JSON.parse(calls(b, PREVIEWS)[0]!.body!)).toEqual({ operation: 'firmware.update', release_id: 'rel-3', method: 'ota' });
    expect(within(region('Firmware update').getByRole('list', { name: 'What changes' })).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Current version 0.3.20',
      'Target version 0.3.21',
      'Release rel-3',
      'Method ota',
      'Route The broker',
    ]);
    await settle(JOB_POLL_MS * 2);
    expect(count(b, APPLY)).toBe(0);
    fireEvent.click(within(screen.getByRole('group', { name: 'Confirm the update' })).getByRole('button', { name: 'Apply the update' }));
    await settle();
    expect(count(b, APPLY)).toBe(1);
    const fw = () => region('Firmware update');
    expect(fw().getByText('Firmware update job-5: Accepted by the Backend, not yet sent to the device.')).toBeInTheDocument();
    expect(fw().getByText('Phase: Queued at the Backend')).toBeInTheDocument();
    expect(jobsList().getByText('Firmware update job-5')).toBeInTheDocument();

    const steps: Array<[string, string]> = [
      ['Sent to the device, no answer yet. Sent is not done.', 'Offered to the device'],
      ['The device is working on it, no result yet.', 'Writing the image (40 %)'],
      ['The device is working on it, no result yet.', 'The device is rebooting'],
      ['The device is working on it, no result yet.', 'Installed; waiting for the device to say hello with the new version'],
    ];
    for (const [state, phase] of steps) {
      await settle(JOB_POLL_MS);
      expect(fw().getByText(`Firmware update job-5: ${state}`)).toBeInTheDocument();
      expect(fw().getByText(`Phase: ${phase}`)).toBeInTheDocument();
      expect(fw().getByText('Not updated yet: the device has not confirmed the new version.')).toBeInTheDocument();
      expect(fw().queryByText(/^Updated/)).toBeNull();
    }
    await settle(JOB_POLL_MS);
    expect(fw().getByText(`Firmware update job-5: Succeeded at ${t(T0 + 30)}.`)).toBeInTheDocument();
    expect(fw().getByText("Phase: Confirmed by the device's hello")).toBeInTheDocument();
    expect(fw().getByText("Updated: the device's hello names 0.3.21.")).toBeInTheDocument();
    expect(within(jobsList().getByText('Firmware update job-5').closest('li')!).getByText(/· Succeeded$/)).toBeInTheDocument();
    // The release chosen for the update is cleared: nothing is previewed again until a release is chosen anew.
    expect(fw().getByRole('button', { name: 'Preview the update' })).toBeDisabled();
    expect(fw().getByRole('button', { name: 'Show the releases' })).toBeInTheDocument();
    const polled = count(b, 'GET /jobs/job-5');
    await settle(JOB_POLL_MS * 3);
    expect(count(b, 'GET /jobs/job-5')).toBe(polled);
    expect(count(b, APPLY)).toBe(1);
  });

  it('an update that ends unknown is shown as unknown, never as updated', async () => {
    const b = backend();
    route(b, 'POST', '/devices/dev-1/previews', json(previewUpdate));
    route(b, 'POST', '/previews/prv-1/apply', applied(updateJob('job-6', 'dispatched', 'offered')));
    route(b, 'GET', '/jobs/job-6', json(updateJob('job-6', 'unknown', 'unknown', null, { outcome: outcome('abandon_deadline', T0 + 3600) })));
    mount(b);
    await settle();
    await chooseRelease(/^0\.3\.21/);
    fireEvent.click(region('Firmware update').getByRole('button', { name: 'Preview the update' }));
    await settle();
    fireEvent.click(region('Firmware update').getByRole('button', { name: 'Apply the update' }));
    await settle();
    // Sent is not done.
    expect(region('Firmware update').getByText('Firmware update job-6: Sent to the device, no answer yet. Sent is not done.')).toBeInTheDocument();
    expect(region('Firmware update').getByText('Not updated yet: the device has not confirmed the new version.')).toBeInTheDocument();
    await settle(JOB_POLL_MS);
    expect(
      region('Firmware update').getByText(
        `Firmware update job-6: Unknown at ${t(T0 + 3600)} (abandon_deadline): nothing settled it, and what the device did is not known.`,
      ),
    ).toBeInTheDocument();
    expect(
      region('Firmware update').getByText(
        'Not known whether the device updated: nothing settled the job. The device stays busy until it says hello or its agent reports.',
      ),
    ).toBeInTheDocument();
    expect(region('Firmware update').queryByText(/^Updated|Succeeded/)).toBeNull();
  });

  it('a device that needs a recovery shows the notice and no update', async () => {
    const b = backend({ device: view({ needs_recovery: true }) });
    mount(b);
    await settle();
    expect(region('Firmware update').getByText('No update is offered: the device needs a recovery (a UF2 copy), and must say hello again first.')).toBeInTheDocument();
    expect(region('Firmware update').queryByRole('button')).toBeNull();
    expect(count(b, 'GET /devices/dev-1/releases')).toBe(0);
  });

  it('a recovery the capabilities report also offers no update', async () => {
    const b = backend({ caps: capsOf([devCaps(ALL_OPS, true)]) });
    mount(b);
    await settle();
    expect(region('Firmware update').getByText(/No update is offered: the device needs a recovery/)).toBeInTheDocument();
    expect(region('Firmware update').queryByRole('button')).toBeNull();
  });

  it('an update that ends needing a recovery offers no further update', async () => {
    const b = backend();
    route(b, 'POST', '/devices/dev-1/previews', json(previewUpdate));
    route(b, 'POST', '/previews/prv-1/apply', applied(updateJob('job-7', 'dispatched', 'offered')));
    route(
      b,
      'GET',
      '/jobs/job-7',
      json(updateJob('job-7', 'failed', 'needs_recovery', 20, { outcome: { reason: 'agent_reported', device_status: 'needs_recovery', at: T0 + 50 } })),
    );
    mount(b);
    await settle();
    await chooseRelease(/^0\.3\.21/);
    fireEvent.click(region('Firmware update').getByRole('button', { name: 'Preview the update' }));
    await settle();
    fireEvent.click(region('Firmware update').getByRole('button', { name: 'Apply the update' }));
    await settle(JOB_POLL_MS);
    expect(region('Firmware update').getByText('Not updated: the device needs a recovery.')).toBeInTheDocument();
    expect(region('Firmware update').getByText(/No update is offered: the device needs a recovery/)).toBeInTheDocument();
    expect(region('Firmware update').queryByRole('button', { name: /Show the releases|Preview the update/ })).toBeNull();
  });

  it('an open update offers no second one', async () => {
    const b = backend({ device: view({ update: { job_id: 'job-4', release_id: 'rel-3', phase: 'transferring' } }) });
    mount(b);
    await settle();
    expect(region('Firmware update').getByText('An update is open on this device (job job-4, phase transferring). Only one update runs at a time.')).toBeInTheDocument();
    expect(region('Firmware update').queryByRole('button')).toBeNull();
  });

  it('stops following the update when the page goes away', async () => {
    const b = backend();
    route(b, 'POST', '/devices/dev-1/previews', json(previewUpdate));
    route(b, 'POST', '/previews/prv-1/apply', applied(updateJob('job-5', 'dispatched', 'offered')));
    route(b, 'GET', '/jobs/job-5', json(updateJob('job-5', 'running', 'transferring', 10)));
    const v = mount(b);
    await settle();
    await chooseRelease(/^0\.3\.21/);
    fireEvent.click(region('Firmware update').getByRole('button', { name: 'Preview the update' }));
    await settle();
    fireEvent.click(region('Firmware update').getByRole('button', { name: 'Apply the update' }));
    await settle(JOB_POLL_MS);
    expect(count(b, 'GET /jobs/job-5')).toBe(1);
    v.unmount();
    await settle(JOB_POLL_MS * 5);
    expect(count(b, 'GET /jobs/job-5')).toBe(1);
  });

  it('gives up following after the bound and says the outcome is not known yet', async () => {
    const b = backend();
    route(b, 'POST', '/devices/dev-1/previews', json(previewUpdate));
    route(b, 'POST', '/previews/prv-1/apply', applied(updateJob('job-5', 'dispatched', 'offered')));
    route(b, 'GET', '/jobs/job-5', json(updateJob('job-5', 'running', 'transferring', 10)));
    mount(b);
    await settle();
    await chooseRelease(/^0\.3\.21/);
    fireEvent.click(region('Firmware update').getByRole('button', { name: 'Preview the update' }));
    await settle();
    fireEvent.click(region('Firmware update').getByRole('button', { name: 'Apply the update' }));
    await settle(JOB_LONG_POLL_MAX_MS + JOB_POLL_SLOW_MS * 2);
    const polled = count(b, 'GET /jobs/job-5');
    expect(polled).toBeLessThanOrEqual(60_000 / JOB_POLL_MS + JOB_LONG_POLL_MAX_MS / JOB_POLL_SLOW_MS + 1);
    expect(region('Firmware update').getByText('No answer came while the Reader waited. The outcome is not known yet.')).toBeInTheDocument();
    expect(region('Firmware update').queryByText(/^Updated/)).toBeNull();
    await settle(JOB_POLL_SLOW_MS * 5);
    expect(count(b, 'GET /jobs/job-5')).toBe(polled);
  });
});

describe('device page: refusals and offers', () => {
  it('each refusal is its own section\'s, with its request id; the rest of the page works', async () => {
    const b = backend();
    route(b, 'POST', '/devices/dev-1/previews', err(403, 'forbidden', 'Not an owner of this fleet', 'req-31'), err(409, 'device_busy', 'An update is open', 'req-32'));
    mount(b);
    await settle();
    await typeAccount('u-user-1');
    fireEvent.click(region('Assignment').getByRole('button', { name: 'Preview the assignment' }));
    await settle();
    expect(region('Assignment').getByText('Refused')).toBeInTheDocument();
    expect(
      region('Assignment').getByText('The Backend refused the preview of the assignment (forbidden): Not an owner of this fleet (request ID req-31). Nothing was changed.'),
    ).toBeInTheDocument();
    // The update section, the reads and the device header still work.
    expect(region('Firmware update').queryByText(/refused/)).toBeNull();
    await chooseRelease(/^0\.3\.21/);
    fireEvent.click(region('Firmware update').getByRole('button', { name: 'Preview the update' }));
    await settle();
    expect(region('Firmware update').getByText('The device is busy')).toBeInTheDocument();
    expect(region('Firmware update').getByText(/\(device_busy\): An update is open \(request ID req-32\)/)).toBeInTheDocument();
    expect(region('Assignment').getByText(/req-31/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'dev-1' })).toBeInTheDocument();
    expect(region('Health').getByRole('button', { name: 'Read health' })).toBeInTheDocument();
    // A refusal offers to start again; nothing was applied.
    expect(region('Assignment').getByRole('button', { name: 'Preview the assignment' })).toBeInTheDocument();
    expect(count(b, APPLY)).toBe(0);
  });

  it('shows the contract\'s refusal of an unpublished release, of a downgrade, and of an unsupported update', async () => {
    const b = backend();
    route(
      b,
      'POST',
      '/devices/dev-1/previews',
      err(422, 'release_not_published', 'No such published release', 'req-41'),
      err(501, 'not_enabled', 'Installing an older release is not enabled', 'req-42'),
      err(501, 'unsupported', 'The device does not advertise update.ota', 'req-43'),
    );
    mount(b);
    await settle();
    await chooseRelease(/^0\.3\.21/);
    const fw = () => region('Firmware update');
    fireEvent.click(fw().getByRole('button', { name: 'Preview the update' }));
    await settle();
    expect(fw().getByText('Release not published')).toBeInTheDocument();
    expect(fw().getByText(/\(release_not_published\): No such published release \(request ID req-41\)/)).toBeInTheDocument();
    fireEvent.click(fw().getByRole('button', { name: 'Preview the update' }));
    await settle();
    expect(fw().getByText('Not enabled by this Backend')).toBeInTheDocument();
    expect(fw().getByText(/\(not_enabled\): Installing an older release is not enabled \(request ID req-42\)/)).toBeInTheDocument();
    fireEvent.click(fw().getByRole('button', { name: 'Preview the update' }));
    await settle();
    expect(fw().getByText('Not supported by this device')).toBeInTheDocument();
    expect(fw().getByText(/req-43/)).toBeInTheDocument();
    expect(count(b, APPLY)).toBe(0);
  });

  it('an apply refused for a busy device says so, with its request id, and applies nothing else', async () => {
    const b = backend();
    route(b, 'POST', '/devices/dev-1/previews', json(assignPreview()));
    route(b, 'POST', '/previews/prv-1/apply', err(409, 'device_busy', 'An update is open', 'req-51'));
    mount(b);
    await settle();
    await typeAccount('u-user-1');
    fireEvent.click(region('Assignment').getByRole('button', { name: 'Preview the assignment' }));
    await settle();
    fireEvent.click(region('Assignment').getByRole('button', { name: 'Apply the assignment' }));
    await settle();
    expect(region('Assignment').getByText('The Backend refused the assignment (device_busy): An update is open (request ID req-51). Nothing was changed.')).toBeInTheDocument();
    await settle(JOB_POLL_MS * 3);
    expect(count(b, APPLY)).toBe(1);
  });

  it('a device that never reported its version is offered no release, and says why', async () => {
    const b = backend();
    route(b, 'GET', '/devices/dev-1/releases', json({ ...releases, current_version: null }));
    mount(b);
    await settle();
    fireEvent.click(region('Firmware update').getByRole('button', { name: 'Show the releases' }));
    await settle();
    expect(
      region('Firmware update').getByText('The device never reported the version it runs, so no release can be shown to be newer, and none is offered.'),
    ).toBeInTheDocument();
    expect(region('Firmware update').queryAllByRole('radio')).toHaveLength(0);
    expect(region('Firmware update').queryByText(/The device runs/)).toBeNull();
    expect(region('Firmware update').queryByText(/not offered: the one the device runs/)).toBeNull();
  });

  it('a refused release list is the update section\'s alone', async () => {
    const b = backend();
    route(b, 'GET', '/devices/dev-1/releases', err(403, 'forbidden', 'Not an owner', 'req-61'));
    mount(b);
    await settle();
    fireEvent.click(region('Firmware update').getByRole('button', { name: 'Show the releases' }));
    await settle();
    expect(region('Firmware update').getByText('Could not read the releases. Refused (forbidden): Not an owner (request ID req-61)')).toBeInTheDocument();
    expect(region('Assignment').getByRole('textbox', { name: 'Account id' })).toBeInTheDocument();
  });

  it('offers no change the capabilities do not allow and make available', async () => {
    const ops = [
      op('device.read'),
      op('health.read'),
      op('releases.list'),
      op('firmware.update', 'unsupported', true, 'The device does not advertise update.ota.'),
      op('device.assign', 'available', false),
    ];
    const b = backend({ caps: capsOf([devCaps(ops)]) });
    mount(b);
    await settle();
    expect(region('Assignment').getByText('An assignment is not offered to you for this device.')).toBeInTheDocument();
    expect(region('Assignment').getByText('An unassignment is not offered to you for this device.')).toBeInTheDocument();
    expect(region('Assignment').queryByRole('button')).toBeNull();
    expect(region('Assignment').queryByRole('textbox')).toBeNull();
    expect(region('Firmware update').getByText('This device does not support a firmware update. The device does not advertise update.ota.')).toBeInTheDocument();
    expect(region('Firmware update').queryByRole('button')).toBeNull();
  });

  it('a feature this Backend does not enable offers nothing', async () => {
    const b = backend({ caps: capsOf([devCaps()], [DOWNGRADE, { name: 'assignment', state: 'not_enabled', reason: 'Assignment is off here.' }]) });
    mount(b);
    await settle();
    expect(region('Assignment').getAllByText('Not offered by this Backend: Assignment is off here.')).toHaveLength(2);
    expect(region('Assignment').queryByRole('button')).toBeNull();
    expect(region('Firmware update').getByRole('button', { name: 'Show the releases' })).toBeInTheDocument();
  });

  it('without the right to list releases, no update is offered', async () => {
    const ops = [op('device.read'), op('firmware.update'), op('releases.list', 'available', false)];
    const b = backend({ caps: capsOf([devCaps(ops)]) });
    mount(b);
    await settle();
    expect(region('Firmware update').getByText('A list of releases is not offered to you for this device.')).toBeInTheDocument();
    expect(region('Firmware update').queryByRole('button')).toBeNull();
  });
});

describe('device page: assignment offers', () => {
  const OFFER_OPS = [...ALL_OPS, op('device.offer'), op('device.offer_withdraw'), op('offers.list')];
  const OFFERS = 'GET /devices/dev-1/assignment-offers';
  const pendingOne = { ...applyOffer.offer, device_id: 'dev-1', created_at: T0, expires_at: T0 + 3600 };
  const withdrawn = { ...pendingOne, state: 'withdrawn', withdrawn_at: T0 + 60 };
  const offerShown = (over: Partial<DmPreview['change']> = {}) =>
    json({ ...previewOffer, device_id: 'dev-1', change: { ...previewOffer.change, offer_expires_at: T0 + 3600, ...over } });
  const withdrawShown = () =>
    json({ ...previewOffer, device_id: 'dev-1', operation: 'device.offer_withdraw', change: { offer_id: 'aoff-1', offer_account_id: 'u-user-1' } });
  const offerList = () => within(region('Assignment').getByRole('list', { name: 'Offers of this device' }));

  it('offers the device through a preview and one apply, lists it pending, then withdraws it the same way', async () => {
    const b = backend({ caps: capsOf([devCaps(OFFER_OPS)]) });
    route(
      b,
      'GET',
      '/devices/dev-1/assignment-offers',
      json({ device_id: 'dev-1', items: [] }),
      json({ device_id: 'dev-1', items: [pendingOne] }),
      json({ device_id: 'dev-1', items: [withdrawn] }),
    );
    route(b, 'POST', '/devices/dev-1/previews', offerShown(), withdrawShown());
    route(
      b,
      'POST',
      '/previews/prv-1/apply',
      json({ ...applyOffer, offer: pendingOne }, 202),
      json({ ...applyOffer, offer: withdrawn }, 202),
    );
    mount(b);
    await settle();
    expect(region('Assignment').getByText('This device has not been offered to anyone.')).toBeInTheDocument();
    expect(region('Assignment').getByText('No offer of this device is pending: there is nothing to withdraw.')).toBeInTheDocument();
    const previewButton = () => region('Assignment').getByRole('button', { name: 'Preview the offer' });
    expect(previewButton()).toBeDisabled();
    fireEvent.change(region('Assignment').getByRole('textbox', { name: 'Offer to account id' }), { target: { value: 'u-user-1' } });
    fireEvent.change(region('Assignment').getByRole('combobox', { name: 'The offer lasts' }), { target: { value: '3600' } });
    await settle();
    fireEvent.click(previewButton());
    await settle();
    expect(calls(b, PREVIEWS).map((c) => JSON.parse(c.body!))).toEqual([{ operation: 'device.offer', account_id: 'u-user-1', expires_in_s: 3600 }]);
    const shown = within(region('Assignment').getByRole('list', { name: 'What the offer does' }));
    expect(shown.getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Offered to u-user-1',
      `Expires ${t(T0 + 3600)} if applied now (counted from the apply)`,
      'Withdraws Nothing: no offer is pending',
      'The device Stays unassigned until the person accepts the offer in their Reader',
    ]);
    // The preview alone makes no offer.
    await settle(JOB_POLL_MS * 3);
    expect(count(b, APPLY)).toBe(0);

    fireEvent.click(within(screen.getByRole('group', { name: 'Confirm the offer' })).getByRole('button', { name: 'Apply the offer' }));
    await settle();
    expect(count(b, APPLY)).toBe(1);
    expect(calls(b, APPLY)[0]!.headers.get('Idempotency-Key')).toMatch(/^dm-/);
    expect(region('Assignment').getByText(/Applied\. The Backend made this change when it was applied; there is no job to follow\./)).toBeInTheDocument();
    // The apply reads the offers again: the new one is pending, and it is what a withdrawal names.
    expect(count(b, OFFERS)).toBe(2);
    expect(offerList().getByText(/to u-user-1, by u-owner-a/).closest('li')!.textContent).toContain('Pending: waiting for an answer');
    expect(region('Assignment').getByText('Withdraws aoff-1, to u-user-1.')).toBeInTheDocument();

    fireEvent.click(region('Assignment').getByRole('button', { name: 'Preview the withdrawal' }));
    await settle();
    expect(calls(b, PREVIEWS).map((c) => JSON.parse(c.body!))[1]).toEqual({ operation: 'device.offer_withdraw', offer_id: 'aoff-1' });
    expect(
      within(region('Assignment').getByRole('list', { name: 'What the withdrawal does' }))
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['Offer aoff-1', 'Offered to u-user-1', 'Afterwards The person can no longer accept it']);
    fireEvent.click(within(screen.getByRole('group', { name: 'Confirm the withdrawal' })).getByRole('button', { name: 'Apply the withdrawal' }));
    await settle();
    expect(count(b, APPLY)).toBe(2);
    expect(count(b, OFFERS)).toBe(3);
    expect(offerList().getByText(/to u-user-1, by u-owner-a/).closest('li')!.textContent).toContain(`Withdrawn, ${t(T0 + 60)}`);
    expect(region('Assignment').getByText('No offer of this device is pending: there is nothing to withdraw.')).toBeInTheDocument();
  });

  it('offers the device to an email address: the address is normalised, no account is named, and the wording says nothing of whether it has one', async () => {
    const byAddress = { ...pendingOne, account_id: undefined, offered_to: 'new.person@example.org' };
    const b = backend({ caps: capsOf([devCaps(OFFER_OPS)]) });
    route(b, 'GET', '/devices/dev-1/assignment-offers', json({ device_id: 'dev-1', items: [] }), json({ device_id: 'dev-1', items: [byAddress] }));
    route(b, 'POST', '/devices/dev-1/previews', json({ ...previewOffer, device_id: 'dev-1', change: { offer_address: 'new.person@example.org', offer_expires_at: T0 + 3600, withdraws_offer_id: null } }));
    route(b, 'POST', '/previews/prv-1/apply', json({ ...applyOffer, offer: byAddress }, 202));
    mount(b);
    await settle();
    const assignment = region('Assignment');
    const previewButton = () => assignment.getByRole('button', { name: 'Preview the offer' });
    fireEvent.change(assignment.getByRole('combobox', { name: 'Offer to' }), { target: { value: 'address' } });
    expect(assignment.queryByRole('textbox', { name: 'Offer to account id' })).toBeNull();
    const input = assignment.getByRole('textbox', { name: 'Offer to email address' });
    expect(assignment.getByText(/If this address has no account yet, an invitation is sent with the offer\./)).toBeInTheDocument();
    expect(assignment.queryByText(/does not have an account|has an account\b(?! yet)/)).toBeNull();
    for (const bad of ['u-user-1', 'a@b c', '@b.c', 'a@', 'a@@b', `${'x'.repeat(251)}@b.c`]) {
      fireEvent.change(input, { target: { value: bad } });
      expect(previewButton()).toBeDisabled();
      expect(assignment.getByRole('alert').textContent).toBe('An email address is a name, an at sign and a domain, with no spaces, and at most 254 characters.');
    }
    fireEvent.change(input, { target: { value: '  New.Person@Example.ORG ' } });
    expect(assignment.queryByRole('alert')).toBeNull();
    fireEvent.click(previewButton());
    await settle();
    expect(calls(b, PREVIEWS).map((c) => JSON.parse(c.body!))).toEqual([{ operation: 'device.offer', address: 'new.person@example.org', expires_in_s: 604800 }]);
    expect(within(assignment.getByRole('list', { name: 'What the offer does' })).getAllByRole('listitem')[0]!.textContent).toBe('Offered to new.person@example.org');
    fireEvent.click(within(screen.getByRole('group', { name: 'Confirm the offer' })).getByRole('button', { name: 'Apply the offer' }));
    await settle();
    expect(offerList().getByText(/to new\.person@example\.org, by u-owner-a/).closest('li')!.textContent).toContain('Pending: waiting for an answer');
    expect(assignment.getByText('Withdraws aoff-1, to new.person@example.org.')).toBeInTheDocument();
  });

  it('offers by account id as before, and the id of an account is not taken for an address', async () => {
    const b = backend({ caps: capsOf([devCaps(OFFER_OPS)]) });
    route(b, 'GET', '/devices/dev-1/assignment-offers', json({ device_id: 'dev-1', items: [] }));
    mount(b);
    await settle();
    const assignment = region('Assignment');
    expect((assignment.getByRole('combobox', { name: 'Offer to' }) as HTMLSelectElement).value).toBe('account');
    fireEvent.change(assignment.getByRole('textbox', { name: 'Offer to account id' }), { target: { value: 'a@b.c' } });
    expect(assignment.getByRole('button', { name: 'Preview the offer' })).toBeDisabled();
    expect(assignment.getByRole('alert').textContent).toBe('An account id is 1 to 64 letters, digits, dots, hyphens or underscores.');
  });

  it('offers no device that has an assignee: it is unassigned first', async () => {
    const b = backend({ caps: capsOf([devCaps(OFFER_OPS)]), device: view({ assigned_user_id: 'u-user-2' }) });
    route(b, 'GET', '/devices/dev-1/assignment-offers', json({ device_id: 'dev-1', items: [] }));
    mount(b);
    await settle();
    expect(region('Assignment').getByText('The device is assigned to u-user-2. To offer it to another account, unassign it first.')).toBeInTheDocument();
    expect(region('Assignment').queryByRole('button', { name: 'Preview the offer' })).toBeNull();
    expect(count(b, PREVIEWS)).toBe(0);
  });

  it('shows nothing of offers, and reads none, on a Backend that does not offer them', async () => {
    const b = backend();
    mount(b);
    await settle();
    expect(region('Assignment').queryByText('Offer')).toBeNull();
    expect(region('Assignment').queryByRole('textbox', { name: 'Offer to account id' })).toBeNull();
    expect(count(b, OFFERS)).toBe(0);
  });

  it('says so when the offers cannot be read, and offers no withdrawal', async () => {
    const b = backend({ caps: capsOf([devCaps(OFFER_OPS)]) });
    route(b, 'GET', '/devices/dev-1/assignment-offers', err(503, 'unavailable', 'audit is down', 'req-3'));
    mount(b);
    await settle();
    expect(region('Assignment').getByText(/The device's offers could not be read: audit is down \(request ID req-3\)\./)).toBeInTheDocument();
    expect(region('Assignment').getByText("No withdrawal is offered while the device's offers are not known.")).toBeInTheDocument();
  });
});
