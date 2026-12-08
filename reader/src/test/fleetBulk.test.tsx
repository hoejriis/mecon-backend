import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { createApiClient } from '../api/client';
import { FleetActions } from '../fleet/FleetActions';
import { deviceManagementFor, DM_BASE, type DmCapabilities, type DmDevice, type DmDeviceCapabilities, type DmJob, type DmPreview } from '../api/deviceManagement';
import { AuthContext, type AuthValue } from '../auth/AuthContext';
import { Shell } from '../App';
import { JOB_POLL_LIMIT_MS, JOB_POLL_MS } from '../fleet/reads';
import device from '../../../contracts/device-management/v1/fixtures/device.json';
import previewUpdate from '../../../contracts/device-management/v1/fixtures/preview-update.json';
import fleetInventory from '../../../contracts/device-management/v1/fixtures/fleet-inventory.json';
import releases from '../../../contracts/device-management/v1/fixtures/releases.json';
import { createBackend, json, sessionWith, type Backend } from './backend';

/*
 * Fleet-wide actions on the fleet overview (Fleet workspace): Upgrade All and Health Ping. One
 * operation per device, one confirmation, one apply per device; a partial failure is shown per
 * device and hides no other.
 */

type Op = DmDeviceCapabilities['operations'][number];
const op = (operation: Op['operation'], availability: Op['availability'] = 'available', allowed = true): Op => ({ operation, allowed, availability });
const ALL_OPS = [op('device.read'), op('health.read'), op('releases.list'), op('firmware.update')];

const devCaps = (id: string, operations: Op[] = ALL_OPS, over: Partial<DmDeviceCapabilities> = {}): DmDeviceCapabilities =>
  ({ device_id: id, fleet_id: 'fl-a', role: 'companion', principals: ['fleet_owner'], needs_recovery: false, operations, ...over }) as DmDeviceCapabilities;
const capsOf = (devices: DmDeviceCapabilities[]): DmCapabilities =>
  ({
    contract: 'mecon-device-management/1.0.0-draft.5',
    caller: { user_id: 'u-owner-a', is_admin: false, owned_fleets: ['fl-a'] },
    features: [],
    devices,
  }) as DmCapabilities;
const view = (id: string, over: Partial<DmDevice> = {}): DmDevice => ({ ...(device as unknown as DmDevice), device_id: id, assigned_user_id: null, ...over });

const item = (id: string) => ({ ...fleetInventory.items[0]!, device_id: id, fleet_id: 'fl-a' });

const T0 = 1_000_000;
function job(id: string, deviceId: string, over: Partial<DmJob> = {}): DmJob {
  return {
    id,
    operation: 'health.read',
    device_id: deviceId,
    fleet_id: 'fl-a',
    state: 'accepted',
    created_at: T0,
    updated_at: T0,
    expires_at: T0 + 600,
    peer_id: 'peer-a',
    caller_id: 'u-owner-a',
    outcome: null,
    cancel_requested_at: null,
    args: {},
    ...over,
  } as DmJob;
}
const updJob = (id: string, deviceId: string, state: DmJob['state'] = 'accepted', phase = 'queued') =>
  job(id, deviceId, { operation: 'firmware.update', state, update: { release_id: 'rel-8', from_version: '0.3.20', to_version: '0.3.24', method: 'ota', phase, percent: null, recovery: null } } as Partial<DmJob>);
const err = (status: number, code: string, message: string, request_id = 'req-7') => json({ code, message, request_id, retryable: false }, status);
const notServed = () => new Response('Not Found', { status: 404 });

const previewFor = (id: string, n: number, rev = 0): DmPreview =>
  ({ ...(previewUpdate as DmPreview), preview_id: `prv-${n}`, device_id: id, device_rev: rev, change: { ...previewUpdate.change, target_version: '0.3.24', release_id: 'rel-8' } }) as DmPreview;
const applied = (n: number, j: DmJob, rev = 1) => json({ preview_id: `prv-${n}`, device_rev: rev, audit_id: `aud-${n}`, job: j }, 202);

const route = (b: Backend, method: string, path: string, ...r: Array<() => Response>) => b.on(`${method} ${DM_BASE}${path}`, ...r);

/** Two eligible devices by default; `devs` replaces them. Each device runs 0.3.20, so rel-8 (0.3.24) is the newest newer release. */
function backend(devs: DmDeviceCapabilities[] = [devCaps('dev-1'), devCaps('dev-2')], views: Record<string, DmDevice> = {}): Backend {
  const b = createBackend();
  route(b, 'GET', '/fleets', notServed);
  route(b, 'GET', '/capabilities', json(capsOf(devs)));
  for (const d of devs) {
    route(b, 'GET', `/devices/${d.device_id}`, json(views[d.device_id] ?? view(d.device_id)));
    route(b, 'GET', `/devices/${d.device_id}/releases`, json({ ...releases, device_id: d.device_id }));
  }
  return b;
}

function mount(b: Backend, path = '/fleet', fleet: 'available' | 'unavailable' = 'available') {
  const session = sessionWith({ fleet, admin: 'unavailable' } as never);
  const api = createApiClient({ fetchImpl: b.fetchMock as unknown as typeof fetch, initialCapabilities: session.capabilities });
  const value = { status: 'signedIn', session, devices: { status: 'idle' }, api, refreshSession: async () => null, loadDevices: async () => {} } as unknown as AuthValue;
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
const section = () => within(document.getElementById('fleet-actions-h')!.closest('section') as HTMLElement);
const click = async (name: string | RegExp) => {
  fireEvent.click(section().getByRole('button', { name }));
  await settle();
};
const table = (name: string) => within(section().getByRole('region', { name }));
const rowOf = (name: string, device: string) => within(table(name).getByRole('link', { name: device }).closest('tr') as HTMLElement);
const calls = (b: Backend, method: string, path: string) => b.callsTo(`${method} ${DM_BASE}${path}`);
const keyOf = (c: { headers: Headers }) => c.headers.get('Idempotency-Key');

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function openUpgrade(b: Backend) {
  mount(b);
  await settle();
  await click(/Preview Upgrade All/);
}

describe('fleet actions: eligibility', () => {
  it('counts the eligible devices and lists the others with the reason', async () => {
    const devs = [
      devCaps('dev-1'),
      devCaps('dev-2', [op('device.read'), op('health.read', 'available', false), op('releases.list'), op('firmware.update')]),
      devCaps('dev-3', [op('device.read'), op('health.read', 'unsupported'), op('releases.list'), op('firmware.update', 'unsupported')]),
      devCaps('dev-4', ALL_OPS, { needs_recovery: true }),
      devCaps('dev-5'),
    ];
    const b = backend(devs, { 'dev-5': view('dev-5', { update: { job_id: 'job-9', release_id: 'rel-3', phase: 'queued' } }) });
    mount(b);
    await settle();
    const s = section();
    // Upgrade: dev-1, dev-2 eligible; dev-3 unsupported; dev-4 recovery; dev-5 open update.
    expect(s.getByText('2 of 5 devices are eligible. Each is taken to the newest published release newer than the one it runs; never an older one.')).toBeInTheDocument();
    const left = within(s.getByRole('list', { name: 'Not eligible for Upgrade All' }));
    expect(left.getByText(/dev-3/).closest('li')).toHaveTextContent('not available');
    expect(left.getByText(/dev-4/).closest('li')).toHaveTextContent('needs recovery');
    expect(left.getByText(/dev-5/).closest('li')).toHaveTextContent('an update is open');
    // Health Ping: dev-1, dev-4 (recovery blocks it), dev-5 ... dev-2 not allowed, dev-3 not available.
    const pingLeft = within(s.getByRole('list', { name: 'Not eligible for Health Ping' }));
    expect(pingLeft.getByText(/dev-2/).closest('li')).toHaveTextContent('not allowed');
    expect(pingLeft.getByText(/dev-3/).closest('li')).toHaveTextContent('not available');
    expect(pingLeft.getByText(/dev-4/).closest('li')).toHaveTextContent('needs recovery');
    expect(s.getByRole('button', { name: 'Ping health (2)' })).toBeInTheDocument();
  });

  it('offers nothing where no device is eligible', async () => {
    const b = backend([devCaps('dev-1', [op('device.read'), op('health.read', 'available', false)])]);
    mount(b);
    await settle();
    expect(section().queryByRole('button', { name: /Preview Upgrade All/ })).toBeNull();
    expect(section().queryByRole('button', { name: /Ping health/ })).toBeNull();
    expect(section().getAllByText(/0 of 1 device is eligible/)).toHaveLength(2);
  });

  it('links to the Settings fleet section when the session has the fleet capability, and not otherwise', async () => {
    const r = mount(backend());
    await settle();
    expect(section().getByRole('link', { name: 'Fleet settings' })).toHaveAttribute('href', '/settings/fleet');
    r.unmount();
    // Rendered on its own, with a session that lacks the capability: no link.
    const session = sessionWith({ fleet: 'unavailable', admin: 'unavailable' } as never);
    const api = createApiClient({ fetchImpl: backend().fetchMock as unknown as typeof fetch, initialCapabilities: session.capabilities });
    const value = { status: 'signedIn', session, devices: { status: 'idle' }, api } as unknown as AuthValue;
    render(
      <MemoryRouter>
        <AuthContext.Provider value={value}>
          <FleetActions dm={deviceManagementFor(api)} rows={[]} capsSource={null} online landDevice={() => {}} />
        </AuthContext.Provider>
      </MemoryRouter>,
    );
    expect(screen.getAllByRole('heading', { name: 'Fleet actions' }).length).toBeGreaterThan(0);
    expect(screen.queryByRole('link', { name: 'Fleet settings' })).toBeNull();
  });

  it('reads what each device offers when the inventory carries none', async () => {
    const b = createBackend();
    route(b, 'GET', '/fleets', json({ items: [{ fleet_id: 'fl-a', name: 'North', device_count: 2 }] }));
    route(b, 'GET', '/fleets/fl-a/devices?limit=200', json({ items: [item('dev-1'), item('dev-2')], next_cursor: null }));
    route(b, 'GET', '/capabilities?device_id=dev-1', json(capsOf([devCaps('dev-1')])));
    route(b, 'GET', '/capabilities?device_id=dev-2', json(capsOf([devCaps('dev-2', [op('device.read'), op('health.read', 'available', false)])])));
    mount(b);
    await settle();
    expect(calls(b, 'GET', '/capabilities?device_id=dev-1')).toHaveLength(0);
    expect(section().queryByRole('button', { name: /Ping health/ })).toBeNull();
    await click('Check what the devices offer (2)');
    expect(section().getByRole('button', { name: 'Ping health (1)' })).toBeInTheDocument();
    expect(within(section().getByRole('list', { name: 'Not eligible for Health Ping' })).getByText(/dev-2/).closest('li')).toHaveTextContent('not allowed');
    expect(calls(b, 'GET', '/capabilities?device_id=dev-1')).toHaveLength(1);
  });

  it('says not served when no device can be read by this Backend', async () => {
    const b = createBackend();
    route(b, 'GET', '/fleets', json({ items: [{ fleet_id: 'fl-a', name: 'North', device_count: 1 }] }));
    route(b, 'GET', '/fleets/fl-a/devices?limit=200', json({ items: [item('dev-1')], next_cursor: null }));
    route(b, 'GET', '/capabilities?device_id=dev-1', notServed);
    mount(b);
    await settle();
    await click('Check what the devices offer (1)');
    expect(section().getByText('Not served')).toBeInTheDocument();
    expect(section().queryByRole('button', { name: /Ping health|Preview Upgrade/ })).toBeNull();
  });
});

describe('fleet actions: Upgrade All', () => {
  it('previews each eligible device for the newest newer release, never a downgrade, and writes nothing', async () => {
    const b = backend();
    route(b, 'POST', '/devices/dev-1/previews', json(previewFor('dev-1', 1)));
    route(b, 'POST', '/devices/dev-2/previews', json(previewFor('dev-2', 2)));
    await openUpgrade(b);
    for (const d of ['dev-1', 'dev-2']) {
      const c = calls(b, 'POST', `/devices/${d}/previews`);
      expect(c).toHaveLength(1);
      expect(JSON.parse(c[0]!.body!)).toEqual({ operation: 'firmware.update', release_id: 'rel-8' });
      expect(rowOf('Upgrade All results', d).getByText(/Previewed/)).toBeInTheDocument();
      expect(rowOf('Upgrade All results', d).getByText(/0\.3\.24 \(rel-8\)/)).toBeInTheDocument();
    }
    expect(b.calls.filter((c) => c.path.includes('/apply'))).toHaveLength(0);
    expect(section().getByRole('group', { name: 'Confirm Upgrade All' })).toBeInTheDocument();
  });

  it('lists a device with no newer release as not eligible, and previews nothing for it', async () => {
    const b = backend();
    route(b, 'GET', '/devices/dev-2/releases', json({ device_id: 'dev-2', current_version: '0.3.20', releases: [{ release_id: 'rel-5', version: '0.3.19', methods: ['ota'] }, { release_id: 'rel-9', version: '0.3.20', methods: ['ota'] }] }));
    route(b, 'POST', '/devices/dev-1/previews', json(previewFor('dev-1', 1)));
    await openUpgrade(b);
    expect(calls(b, 'POST', '/devices/dev-2/previews')).toHaveLength(0);
    expect(within(section().getByRole('list', { name: 'Not eligible for Upgrade All' })).getByText(/dev-2/).closest('li')).toHaveTextContent('no newer release');
    expect(table('Upgrade All results').queryByRole('link', { name: 'dev-2' })).toBeNull();
  });

  it('applies each successful preview once after one confirmation, each under its own key, even when pressed twice', async () => {
    // Four devices: with three at a time, the fourth waits for a place, and a second press must still find nothing to apply.
    const ids = ['dev-1', 'dev-2', 'dev-3', 'dev-4'];
    const b = backend(ids.map((id) => devCaps(id)));
    ids.forEach((id, i) => {
      route(b, 'POST', `/devices/${id}/previews`, json(previewFor(id, i + 1)));
      route(b, 'POST', `/previews/prv-${i + 1}/apply`, applied(i + 1, updJob(`job-${i + 1}`, id)));
      route(b, 'GET', `/jobs/job-${i + 1}`, json(updJob(`job-${i + 1}`, id)));
    });
    await openUpgrade(b);
    const confirm = section().getByRole('button', { name: 'Confirm Upgrade All (4)' });
    expect(b.calls.filter((c) => c.path.includes('/apply'))).toHaveLength(0);
    await act(async () => {
      confirm.click();
      confirm.click();
    });
    await settle();
    const sent = [1, 2, 3, 4].map((n) => calls(b, 'POST', `/previews/prv-${n}/apply`));
    for (const c of sent) expect(c).toHaveLength(1);
    const keys = sent.map((c) => keyOf(c[0]!));
    expect(keys.every(Boolean)).toBe(true);
    expect(new Set(keys).size).toBe(4);
    expect(JSON.parse(sent[0]![0]!.body!)).toEqual({ confirm_token: previewUpdate.confirm_token });
    // Applied is accepted, not done.
    expect(rowOf('Upgrade All results', 'dev-1').getByText('Accepted')).toBeInTheDocument();
    expect(section().queryByRole('group', { name: 'Confirm Upgrade All' })).toBeNull();
  });

  it('shows a refused preview with its code, message and request id, and applies only the others', async () => {
    const b = backend();
    route(b, 'POST', '/devices/dev-1/previews', json(previewFor('dev-1', 1)));
    route(b, 'POST', '/devices/dev-2/previews', err(403, 'forbidden', 'not your device', 'req-42'));
    route(b, 'POST', '/previews/prv-1/apply', applied(1, updJob('job-1', 'dev-1')));
    route(b, 'GET', '/jobs/job-1', json(updJob('job-1', 'dev-1')));
    await openUpgrade(b);
    const bad = rowOf('Upgrade All results', 'dev-2');
    expect(bad.getByText('Refused')).toBeInTheDocument();
    expect(bad.getByText(/forbidden.*not your device.*req-42/)).toBeInTheDocument();
    expect(section().getByRole('button', { name: 'Confirm Upgrade All (1)' })).toBeInTheDocument();
    await click('Confirm Upgrade All (1)');
    expect(calls(b, 'POST', '/previews/prv-1/apply')).toHaveLength(1);
    expect(b.calls.filter((c) => c.path.includes('/apply'))).toHaveLength(1);
    expect(rowOf('Upgrade All results', 'dev-1').getByText('Accepted')).toBeInTheDocument();
    expect(rowOf('Upgrade All results', 'dev-2').getByText('Refused')).toBeInTheDocument();
  });

  it('never applies a preview the device has moved on from, and offers a fresh preview for that device', async () => {
    const b = backend(undefined, { 'dev-2': view('dev-2', { device_rev: 5 }) });
    route(b, 'POST', '/devices/dev-1/previews', json(previewFor('dev-1', 1)));
    route(b, 'POST', '/devices/dev-2/previews', json(previewFor('dev-2', 2, 0)), json(previewFor('dev-2', 3, 5)));
    route(b, 'POST', '/previews/prv-1/apply', applied(1, updJob('job-1', 'dev-1')));
    route(b, 'GET', '/jobs/job-1', json(updJob('job-1', 'dev-1')));
    await openUpgrade(b);
    expect(rowOf('Upgrade All results', 'dev-2').getByText('Stale')).toBeInTheDocument();
    await click('Confirm Upgrade All (1)');
    expect(calls(b, 'POST', '/previews/prv-2/apply')).toHaveLength(0);
    expect(rowOf('Upgrade All results', 'dev-2').getByText('Stale')).toBeInTheDocument();
    await click('Make a fresh preview');
    expect(calls(b, 'POST', '/devices/dev-2/previews')).toHaveLength(2);
    // The fresh preview is made, not applied.
    expect(calls(b, 'POST', '/previews/prv-3/apply')).toHaveLength(0);
    expect(rowOf('Upgrade All results', 'dev-2').getByText('Previewed')).toBeInTheDocument();
  });

  it('shows an apply answered stale as stale for that device alone, and does not apply it again', async () => {
    const b = backend();
    route(b, 'POST', '/devices/dev-1/previews', json(previewFor('dev-1', 1)));
    route(b, 'POST', '/devices/dev-2/previews', json(previewFor('dev-2', 2)));
    route(b, 'POST', '/previews/prv-1/apply', applied(1, updJob('job-1', 'dev-1')));
    route(b, 'POST', '/previews/prv-2/apply', err(409, 'stale_preview', 'the device changed'));
    route(b, 'GET', '/jobs/job-1', json(updJob('job-1', 'dev-1')));
    await openUpgrade(b);
    await click('Confirm Upgrade All (2)');
    expect(rowOf('Upgrade All results', 'dev-2').getByText('Stale')).toBeInTheDocument();
    expect(rowOf('Upgrade All results', 'dev-2').getByRole('button', { name: 'Make a fresh preview' })).toBeInTheDocument();
    expect(rowOf('Upgrade All results', 'dev-1').getByText('Accepted')).toBeInTheDocument();
    await settle(JOB_POLL_MS * 3);
    expect(calls(b, 'POST', '/previews/prv-2/apply')).toHaveLength(1);
  });

  it('shows an apply accepted with no job as accepted, follows nothing, offers no fresh preview, and reads the device again', async () => {
    const b = backend();
    route(b, 'POST', '/devices/dev-1/previews', json(previewFor('dev-1', 1)));
    route(b, 'POST', '/devices/dev-2/previews', json(previewFor('dev-2', 2)));
    route(b, 'POST', '/previews/prv-1/apply', applied(1, updJob('job-1', 'dev-1')));
    route(b, 'POST', '/previews/prv-2/apply', json({ preview_id: 'prv-2', device_rev: 1, audit_id: 'aud-2', job: null }, 202));
    route(b, 'GET', '/jobs/job-1', json(updJob('job-1', 'dev-1')));
    await openUpgrade(b);
    const readsBefore = calls(b, 'GET', '/devices/dev-2').length;
    await click('Confirm Upgrade All (2)');
    await settle(JOB_POLL_MS * 3);
    const row = rowOf('Upgrade All results', 'dev-2');
    expect(row.getByText('Accepted, no job')).toBeInTheDocument();
    expect(row.getByText(/accepted the update to .* but named no job, so there is nothing to follow/)).toBeInTheDocument();
    expect(row.queryByText(/Could not/)).toBeNull();
    expect(row.queryByRole('button', { name: 'Make a fresh preview' })).toBeNull();
    expect(calls(b, 'GET', '/devices/dev-2').length).toBeGreaterThan(readsBefore);
    // Nothing is followed for it, and it is applied once.
    expect(b.calls.filter((c) => c.method === 'GET' && c.path.includes('/jobs/') && !c.path.endsWith('/jobs/job-1'))).toHaveLength(0);
    expect(calls(b, 'POST', '/previews/prv-2/apply')).toHaveLength(1);
    expect(rowOf('Upgrade All results', 'dev-1').getByText('Accepted')).toBeInTheDocument();
  });

  it('does not say an apply succeeded when its outcome is not known, and checks again under the same key', async () => {
    const b = backend();
    route(b, 'POST', '/devices/dev-1/previews', json(previewFor('dev-1', 1)));
    route(b, 'POST', '/devices/dev-2/previews', json(previewFor('dev-2', 2)));
    route(b, 'POST', '/previews/prv-1/apply', applied(1, updJob('job-1', 'dev-1')));
    route(b, 'POST', '/previews/prv-2/apply', json({ preview_id: 'prv-2', device_rev: 1, audit_id: 'aud-2', job: updJob('job-2', 'dev-2') }, 200));
    route(b, 'GET', '/jobs/job-1', json(updJob('job-1', 'dev-1')));
    route(b, 'GET', '/jobs/job-2', json(updJob('job-2', 'dev-2')));
    // The second device's apply fails at the network level, once.
    const impl = b.fetchMock.getMockImplementation()!;
    b.fetchMock.mockImplementation(async (input, init) => {
      if (String(input).endsWith('/previews/prv-2/apply') && calls(b, 'POST', '/previews/prv-2/apply').length === 0) {
        b.calls.push({ method: 'POST', path: `${DM_BASE}/previews/prv-2/apply`, api: false, headers: new Headers(init?.headers), body: String(init?.body) });
        throw new TypeError('network');
      }
      return impl(input, init);
    });
    await openUpgrade(b);
    await click('Confirm Upgrade All (2)');
    const row = rowOf('Upgrade All results', 'dev-2');
    expect(row.getByText('Unknown')).toBeInTheDocument();
    expect(row.queryByText('Succeeded')).toBeNull();
    fireEvent.click(row.getByRole('button', { name: 'Check again' }));
    await settle();
    const sent = calls(b, 'POST', '/previews/prv-2/apply');
    expect(sent).toHaveLength(2);
    expect(keyOf(sent[0]!)).toBeTruthy();
    expect(keyOf(sent[1]!)).toEqual(keyOf(sent[0]!));
    expect(rowOf('Upgrade All results', 'dev-2').getByText(/The Backend had this already/)).toBeInTheDocument();
  });

  it('follows each job: sent is not success, success is the device', async () => {
    const b = backend([devCaps('dev-1')]);
    route(b, 'POST', '/devices/dev-1/previews', json(previewFor('dev-1', 1)));
    route(b, 'POST', '/previews/prv-1/apply', applied(1, updJob('job-1', 'dev-1')));
    route(b, 'GET', '/jobs/job-1', json(updJob('job-1', 'dev-1', 'dispatched', 'offered')), json(updJob('job-1', 'dev-1', 'succeeded', 'confirmed')));
    await openUpgrade(b);
    await click('Confirm Upgrade All (1)');
    await settle(JOB_POLL_MS);
    const row = rowOf('Upgrade All results', 'dev-1');
    expect(row.getByText('Sent, no answer yet')).toBeInTheDocument();
    expect(row.queryByText('Succeeded')).toBeNull();
    await settle(JOB_POLL_MS);
    expect(rowOf('Upgrade All results', 'dev-1').getByText('Succeeded')).toBeInTheDocument();
  });

  it('says a non-upgrade preview is left out', async () => {
    const b = backend([devCaps('dev-1')]);
    route(b, 'POST', '/devices/dev-1/previews', json({ ...previewFor('dev-1', 1), change: { ...previewUpdate.change, target_version: '0.3.19' } }));
    await openUpgrade(b);
    expect(rowOf('Upgrade All results', 'dev-1').getByText(/does not take the device to a newer version/)).toBeInTheDocument();
    expect(section().queryByRole('button', { name: /Confirm Upgrade All/ })).toBeNull();
  });

  it('shows a Backend that does not serve the preview as not served, never as empty', async () => {
    const b = backend([devCaps('dev-1')]);
    route(b, 'POST', '/devices/dev-1/previews', notServed);
    await openUpgrade(b);
    expect(rowOf('Upgrade All results', 'dev-1').getByText('Not served')).toBeInTheDocument();
    expect(section().queryByRole('button', { name: /Confirm Upgrade All/ })).toBeNull();
  });

  it('runs at most three devices at a time', async () => {
    const devs = ['dev-1', 'dev-2', 'dev-3', 'dev-4', 'dev-5'].map((id) => devCaps(id));
    const b = backend(devs);
    let open = 0;
    let most = 0;
    const real = b.fetchMock.getMockImplementation()!;
    b.fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/releases')) {
        open++;
        most = Math.max(most, open);
        await new Promise((r) => setTimeout(r, 50));
        open--;
      }
      return real(input, init);
    });
    mount(b);
    await settle();
    fireEvent.click(section().getByRole('button', { name: /Preview Upgrade All/ }));
    await settle(500);
    expect(most).toBe(3);
  });
});

describe('fleet actions: Health Ping', () => {
  it('asks once for all devices, then starts one read per device and shows each result', async () => {
    const b = backend();
    route(b, 'POST', '/devices/dev-1/reads', json({ audit_id: 'aud-1', job: job('job-1', 'dev-1') }, 202));
    route(b, 'POST', '/devices/dev-2/reads', err(403, 'forbidden', 'no right', 'req-99'));
    route(b, 'GET', '/jobs/job-1', json(job('job-1', 'dev-1', { state: 'dispatched' })), json(job('job-1', 'dev-1', { state: 'succeeded', outcome: { reason: 'device_final', device_status: null, at: T0 + 5 } } as Partial<DmJob>)));
    mount(b);
    await settle();
    fireEvent.click(section().getByRole('button', { name: 'Ping health (2)' }));
    await settle();
    const ask = within(section().getByRole('group', { name: 'Confirm Health Ping' }));
    expect(ask.getByText(/no preview: this starts 2 reads, one per device/i)).toBeInTheDocument();
    expect(ask.getByRole('list', { name: 'Devices to ping' })).toHaveTextContent('dev-1');
    expect(b.calls.filter((c) => c.path.endsWith('/reads'))).toHaveLength(0);
    await click('Confirm Health Ping (2)');
    const r1 = calls(b, 'POST', '/devices/dev-1/reads');
    const r2 = calls(b, 'POST', '/devices/dev-2/reads');
    expect(r1).toHaveLength(1);
    expect(r2).toHaveLength(1);
    expect(JSON.parse(r1[0]!.body!)).toEqual({ operation: 'health.read' });
    expect(keyOf(r1[0]!)).toBeTruthy();
    expect(keyOf(r1[0]!)).not.toEqual(keyOf(r2[0]!));
    // One refused; the other is only accepted, which is not success.
    const bad = rowOf('Health Ping results', 'dev-2');
    expect(bad.getByText('Refused')).toBeInTheDocument();
    expect(bad.getByText(/forbidden.*no right.*req-99/)).toBeInTheDocument();
    const good = rowOf('Health Ping results', 'dev-1');
    expect(good.getByText('Accepted')).toBeInTheDocument();
    expect(good.queryByText('Succeeded')).toBeNull();
    await settle(JOB_POLL_MS);
    expect(rowOf('Health Ping results', 'dev-1').getByText('Sent, no answer yet')).toBeInTheDocument();
    await settle(JOB_POLL_MS);
    expect(rowOf('Health Ping results', 'dev-1').getByText('Succeeded')).toBeInTheDocument();
    expect(rowOf('Health Ping results', 'dev-2').getByText('Refused')).toBeInTheDocument();
  });

  it('starts one read per device even when confirmed twice', async () => {
    const b = backend();
    route(b, 'POST', '/devices/dev-1/reads', json({ audit_id: 'aud-1', job: job('job-1', 'dev-1') }, 202));
    route(b, 'POST', '/devices/dev-2/reads', json({ audit_id: 'aud-2', job: job('job-2', 'dev-2') }, 202));
    route(b, 'GET', '/jobs/job-1', json(job('job-1', 'dev-1')));
    route(b, 'GET', '/jobs/job-2', json(job('job-2', 'dev-2')));
    mount(b);
    await settle();
    await click('Ping health (2)');
    const confirm = section().getByRole('button', { name: 'Confirm Health Ping (2)' });
    await act(async () => {
      confirm.click();
      confirm.click();
    });
    await settle();
    expect(calls(b, 'POST', '/devices/dev-1/reads')).toHaveLength(1);
    expect(calls(b, 'POST', '/devices/dev-2/reads')).toHaveLength(1);
  });

  it('says silence past the limit is unknown, offers Look again, and a later answer settles it', async () => {
    const b = backend([devCaps('dev-1')]);
    route(b, 'POST', '/devices/dev-1/reads', json({ audit_id: 'aud-1', job: job('job-1', 'dev-1') }, 202));
    route(b, 'GET', '/jobs/job-1', json(job('job-1', 'dev-1', { state: 'dispatched' })));
    mount(b);
    await settle();
    await click('Ping health (1)');
    await click('Confirm Health Ping (1)');
    await settle(JOB_POLL_LIMIT_MS + JOB_POLL_MS);
    const row = rowOf('Health Ping results', 'dev-1');
    expect(row.getByText('Unknown')).toBeInTheDocument();
    expect(row.getByText(/the outcome is not known yet/)).toBeInTheDocument();
    expect(row.queryByText('Succeeded')).toBeNull();
    route(b, 'GET', '/jobs/job-1', json(job('job-1', 'dev-1', { state: 'succeeded', outcome: { reason: 'device_final', device_status: null, at: T0 + 5 } } as Partial<DmJob>)));
    fireEvent.click(row.getByRole('button', { name: 'Look again' }));
    await settle(JOB_POLL_MS);
    expect(rowOf('Health Ping results', 'dev-1').getByText('Succeeded')).toBeInTheDocument();
  });

  it('checks an unknown start again under the same key', async () => {
    const b = backend([devCaps('dev-1')]);
    route(b, 'POST', '/devices/dev-1/reads', json({ audit_id: 'aud-1', job: job('job-1', 'dev-1') }, 200));
    route(b, 'GET', '/jobs/job-1', json(job('job-1', 'dev-1')));
    const real = b.fetchMock.getMockImplementation()!;
    let first = true;
    b.fetchMock.mockImplementation(async (input, init) => {
      if (String(input).endsWith('/devices/dev-1/reads') && first) {
        first = false;
        b.calls.push({ method: 'POST', path: `${DM_BASE}/devices/dev-1/reads`, api: false, headers: new Headers(init?.headers), body: String(init?.body) });
        throw new TypeError('network');
      }
      return real(input, init);
    });
    mount(b);
    await settle();
    await click('Ping health (1)');
    await click('Confirm Health Ping (1)');
    const row = rowOf('Health Ping results', 'dev-1');
    expect(row.getByText('Unknown')).toBeInTheDocument();
    fireEvent.click(row.getByRole('button', { name: 'Check again' }));
    await settle();
    const sent = calls(b, 'POST', '/devices/dev-1/reads');
    expect(sent).toHaveLength(2);
    expect(keyOf(sent[1]!)).toEqual(keyOf(sent[0]!));
  });

  it('stops following its jobs when the page is left', async () => {
    const b = backend([devCaps('dev-1')]);
    route(b, 'POST', '/devices/dev-1/reads', json({ audit_id: 'aud-1', job: job('job-1', 'dev-1') }, 202));
    route(b, 'GET', '/jobs/job-1', json(job('job-1', 'dev-1', { state: 'running' })));
    const r = mount(b);
    await settle();
    await click('Ping health (1)');
    await click('Confirm Health Ping (1)');
    await settle(JOB_POLL_MS);
    const before = calls(b, 'GET', '/jobs/job-1').length;
    expect(before).toBeGreaterThan(0);
    r.unmount();
    await settle(JOB_POLL_MS * 5);
    expect(calls(b, 'GET', '/jobs/job-1')).toHaveLength(before);
  });
});

describe('fleet actions: cancel', () => {
  async function pinged(b: Backend, first: DmJob) {
    route(b, 'POST', '/devices/dev-1/reads', json({ audit_id: 'aud-1', job: first }, 202));
    route(b, 'GET', '/jobs/job-1', json(first));
    mount(b);
    await settle();
    await click('Ping health (1)');
    await click('Confirm Health Ping (1)');
  }

  it('cancels a job that can still be cancelled', async () => {
    const b = backend([devCaps('dev-1')]);
    await pinged(b, job('job-1', 'dev-1'));
    route(b, 'POST', '/jobs/job-1/cancel', json(job('job-1', 'dev-1', { state: 'cancelled', outcome: { reason: 'caller_before_dispatch', device_status: null, at: T0 + 2 } } as Partial<DmJob>), 200));
    fireEvent.click(rowOf('Health Ping results', 'dev-1').getByRole('button', { name: 'Cancel' }));
    await settle();
    expect(calls(b, 'POST', '/jobs/job-1/cancel')).toHaveLength(1);
    const row = rowOf('Health Ping results', 'dev-1');
    expect(row.getByText('Cancelled', { selector: 'td' })).toBeInTheDocument();
    expect(row.queryByRole('button', { name: 'Cancel' })).toBeNull();
  });

  it('shows a refusal to cancel as not cancellable, and keeps the job', async () => {
    const b = backend([devCaps('dev-1')]);
    await pinged(b, job('job-1', 'dev-1'));
    route(b, 'POST', '/jobs/job-1/cancel', err(409, 'not_cancellable', 'the device has the job', 'req-5'));
    fireEvent.click(rowOf('Health Ping results', 'dev-1').getByRole('button', { name: 'Cancel' }));
    await settle();
    const row = rowOf('Health Ping results', 'dev-1');
    expect(row.getByText(/Not cancellable \(not_cancellable\): the device has the job.*req-5/)).toBeInTheDocument();
    expect(row.getByText('Accepted')).toBeInTheDocument();
  });

  it('says a recorded cancel is not a cancelled job', async () => {
    const b = backend([devCaps('dev-1')]);
    await pinged(b, job('job-1', 'dev-1'));
    route(b, 'POST', '/jobs/job-1/cancel', json(job('job-1', 'dev-1', { state: 'dispatched', cancel_requested_at: T0 + 1 } as Partial<DmJob>), 202));
    fireEvent.click(rowOf('Health Ping results', 'dev-1').getByRole('button', { name: 'Cancel' }));
    await settle();
    const row = rowOf('Health Ping results', 'dev-1');
    expect(row.getByText(/Cancel requested: the job is not cancelled until the device confirms/)).toBeInTheDocument();
    expect(row.queryByText('Cancelled', { selector: 'td' })).toBeNull();
    expect(row.queryByRole('button', { name: 'Cancel' })).toBeNull();
  });
});

