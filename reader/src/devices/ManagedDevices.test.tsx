import { StrictMode } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AuthContext, type AuthValue } from '../auth/AuthContext';
import { createApiClient } from '../api/client';
import type { Device } from '../api/types';
import { DM_BASE, type DmCapabilities, type DmDeviceCapabilities, type DmJob } from '../api/deviceManagement';
import { createBackend, json, sessionWith, type Backend } from '../test/backend';
import device from '../../../contracts/device-management/v1/fixtures/device.json';
import readAccepted from '../../../contracts/device-management/v1/fixtures/read-accepted.json';
import { HEALTH_POLL_LIMIT_MS, HEALTH_POLL_MS, ManagedDevices } from './ManagedDevices';

const USER = 'u-user-1';
type Op = DmDeviceCapabilities['operations'][number];
const allowed = (operation: Op['operation'], availability: Op['availability'] = 'available'): Op => ({ operation, allowed: true, availability });

function devCaps(over: Partial<DmDeviceCapabilities> = {}): DmDeviceCapabilities {
  return {
    device_id: 'dev-1',
    fleet_id: 'fl-a',
    role: 'companion',
    principals: ['assigned_user'],
    needs_recovery: false,
    operations: [allowed('device.read'), allowed('health.read')],
    ...over,
  } as DmDeviceCapabilities;
}

function caps(devices: DmDeviceCapabilities[]): DmCapabilities {
  return {
    contract: 'mecon-device-management/1.0.0-draft.2',
    caller: { user_id: USER, is_admin: false, owned_fleets: [] },
    features: [],
    devices,
  } as DmCapabilities;
}

const healthJob = (state: DmJob['state'], extra: Partial<DmJob> = {}): DmJob =>
  ({ ...(readAccepted.job as unknown as DmJob), caller_id: USER, state, ...extra }) as DmJob;

const dm = (b: Backend, method: string, path: string, ...r: Array<() => Response>) => b.on(`${method} ${DM_BASE}${path}`, ...r);
const dmCalls = (b: Backend) => b.calls.filter((c) => c.path.startsWith(DM_BASE));

function mount(b: Backend, opts: { strict?: boolean } = {}) {
  const session = sessionWith({});
  const api = createApiClient({ fetchImpl: b.fetchMock as unknown as typeof fetch, initialCapabilities: session.capabilities });
  const value = { status: 'signedIn', session, devices: { status: 'idle' }, api, refreshSession: async () => null } as unknown as AuthValue;
  // The component builds its client on the global fetch; route that to the fake Backend as well.
  vi.stubGlobal('fetch', b.fetchMock);
  const tree = (
    <MemoryRouter>
      <AuthContext.Provider value={value}>
        <ManagedDevices />
      </AuthContext.Provider>
    </MemoryRouter>
  );
  return render(opts.strict ? <StrictMode>{tree}</StrictMode> : tree);
}

const settle = async (ms = 0) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};

function deviceUser(b: Backend, d = devCaps(), jobs: DmJob[] = []) {
  dm(b, 'GET', '/capabilities', json(caps([d])));
  dm(b, 'GET', '/jobs', json({ jobs }));
  dm(b, 'GET', `/devices/${d.device_id}`, json(device));
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('managed devices: availability', () => {
  it('shows unavailable when the Backend has no such route', async () => {
    const b = createBackend();
    dm(b, 'GET', '/capabilities', () => new Response('Not Found', { status: 404 }));
    mount(b);
    await settle();
    expect(screen.getByText('This Backend does not offer device management yet.')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows unavailable when a host answers with its index page', async () => {
    const b = createBackend();
    dm(b, 'GET', '/capabilities', () => new Response('<!doctype html>', { status: 200, headers: { 'Content-Type': 'text/html' } }));
    mount(b);
    await settle();
    expect(screen.getByText('This Backend does not offer device management yet.')).toBeInTheDocument();
  });

  it('shows an error with its request id and tries again on request', async () => {
    const b = createBackend();
    dm(b, 'GET', '/capabilities', json({ code: 'unavailable', message: 'Backend busy', request_id: 'req-4', retryable: true }, 503), json(caps([])));
    dm(b, 'GET', '/jobs', json({ jobs: [] }));
    mount(b);
    await settle();
    expect(screen.getByText('Backend busy')).toBeInTheDocument();
    expect(screen.getByText('Request ID: req-4')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await settle();
    expect(screen.getByText('No devices')).toBeInTheDocument();
  });

  it('makes no request while offline', async () => {
    const b = createBackend();
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    mount(b);
    await settle();
    expect(screen.getByText('You are offline')).toBeInTheDocument();
    expect(dmCalls(b)).toEqual([]);
  });
});

describe('managed devices: what is shown', () => {
  it('shows the device as the Backend knows it and offers a health read', async () => {
    const b = createBackend();
    deviceUser(b);
    mount(b);
    await settle();
    expect(screen.getByText('Companion dev-1')).toBeInTheDocument();
    expect(screen.getByText('assigned to you')).toBeInTheDocument();
    expect(screen.getByText(/Firmware 0\.3\.20 · online/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Read health' })).toBeInTheDocument();
    // The Device User gets health and nothing else.
    expect(screen.getAllByRole('button')).toHaveLength(1);
  });

  it('shows no control for an operation that is not listed, and says so for one that is unsupported', async () => {
    const b = createBackend();
    deviceUser(b, devCaps({ device_id: 'dev-2', operations: [allowed('device.read')] }));
    mount(b);
    await settle();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByText(/does not support a health read/)).toBeNull();

    const b2 = createBackend();
    deviceUser(b2, devCaps({ operations: [allowed('device.read'), allowed('health.read', 'unsupported')] }));
    mount(b2);
    await settle();
    expect(screen.getByText('This device does not support a health read.')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows no control for an operation listed as not allowed', async () => {
    const b = createBackend();
    deviceUser(b, devCaps({ operations: [allowed('device.read'), { operation: 'health.read', allowed: false, availability: 'available' }] }));
    mount(b);
    await settle();
    expect(screen.queryByRole('button', { name: 'Read health' })).toBeNull();
  });

  it('does not read the device when device.read is not allowed', async () => {
    const b = createBackend();
    deviceUser(b, devCaps({ operations: [allowed('health.read')] }));
    mount(b);
    await settle();
    expect(b.count(`GET ${DM_BASE}/devices/dev-1`)).toBe(0);
    expect(screen.queryByText(/Firmware/)).toBeNull();
  });

  it('puts the device on one row line and every further fact on one muted line', async () => {
    const b = createBackend();
    dm(b, 'GET', '/capabilities', json(caps([devCaps()])));
    dm(b, 'GET', '/jobs', json({ jobs: [] }));
    dm(b, 'GET', '/devices/dev-1', json({ ...device, identity_sync: 'pending', update: { job_id: 'job-7', release_id: 'rel-3', phase: 'transferring' } }));
    mount(b);
    await settle();
    const item = screen.getByRole('listitem');
    expect(item.querySelectorAll('.row-line')).toHaveLength(1);
    expect(item.querySelector('.row-line .row-title')?.textContent).toBe('Companion dev-1');
    const subs = item.querySelectorAll('.row-sub');
    expect(subs).toHaveLength(1);
    expect(subs[0]!.textContent).toBe(
      'assigned to you · Firmware 0.3.20 · online (as the Backend last knew it) · Its identity change has not reached the device yet. · A firmware update is open: transferring.',
    );
    // No fact is left on a line of its own.
    expect(item.querySelectorAll(':scope > p.state-body')).toHaveLength(0);
  });

  it('says when the device needs a recovery and when its identity step is pending', async () => {
    const b = createBackend();
    dm(b, 'GET', '/capabilities', json(caps([devCaps({ needs_recovery: true })])));
    dm(b, 'GET', '/jobs', json({ jobs: [] }));
    dm(b, 'GET', '/devices/dev-1', json({ ...device, identity_sync: 'pending', update: { job_id: 'job-7', release_id: 'rel-3', phase: 'transferring' } }));
    mount(b);
    await settle();
    expect(screen.getByText(/needs a recovery \(a UF2 copy\)/)).toBeInTheDocument();
    expect(screen.getByText('Its identity change has not reached the device yet.')).toBeInTheDocument();
    expect(screen.getByText('A firmware update is open: transferring.')).toBeInTheDocument();
  });

  it('offers the enrolee to complete an open enrolment from this Reader, shows a bound one as waiting, and lists no other account\'s', async () => {
    const b = createBackend();
    const enrol = healthJob('accepted', { id: 'job-3', operation: 'device.enrol', device_id: null, fleet_id: 'fl-a', caller_id: 'u-owner-a', args: { role: 'companion', enrolee_id: USER }, enrolment_id: 'enr-1' });
    const bound = healthJob('dispatched', { id: 'job-5', operation: 'device.enrol', device_id: null, fleet_id: 'fl-a', caller_id: 'u-owner-a', args: { role: 'repeater', enrolee_id: USER }, enrolment_id: 'enr-2' });
    const others = healthJob('accepted', { id: 'job-4', operation: 'device.enrol', device_id: null, args: { role: 'companion', enrolee_id: 'u-other' }, enrolment_id: 'enr-3' });
    deviceUser(b, devCaps(), [enrol, bound, others]);
    mount(b);
    await settle();
    expect(screen.getByText('2 enrolments are waiting for you.')).toBeInTheDocument();
    const list = within(screen.getByRole('list', { name: 'Enrolments for you' }));
    expect(list.getAllByRole('listitem')).toHaveLength(2);
    expect(list.getByText(/Enrolment job job-5 is dispatched; it cannot be continued from here\./)).toBeInTheDocument();
    expect(list.queryByRole('button', { name: /enr-2|enr-3/ })).toBeNull();
    // Nothing secret is read until the person connects: the press only shows the enrolee's side of Add Device.
    fireEvent.click(list.getByRole('button', { name: 'Enrol a device for enr-1' }));
    await settle();
    const own = within(screen.getByRole('region', { name: 'Enrol your device (enr-1)' }));
    expect(own.getByText(/Enrolment enr-1 is open for a Companion of account u-user-1/)).toBeInTheDocument();
    expect(own.queryByRole('button', { name: /Cancel|Open an enrolment/ })).toBeNull();
    expect(dmCalls(b).filter((c) => c.path.includes('/enrolments'))).toEqual([]);
  });

  it('shows an empty list as empty', async () => {
    const b = createBackend();
    dm(b, 'GET', '/capabilities', json(caps([])));
    dm(b, 'GET', '/jobs', json({ jobs: [] }));
    mount(b);
    await settle();
    expect(screen.getByText('No devices')).toBeInTheDocument();
  });
});

describe('device settings: one list', () => {
  const assigned = (id: string, label: string): Device =>
    ({ id, label, role: 'companion', reachability: 'online', battery_pct: 80 }) as unknown as Device;
  function mountWith(b: Backend, list: Device[]) {
    const session = sessionWith({});
    const api = createApiClient({ fetchImpl: b.fetchMock as unknown as typeof fetch, initialCapabilities: session.capabilities });
    const value = { status: 'signedIn', session, devices: { status: 'idle' }, api, refreshSession: async () => null } as unknown as AuthValue;
    vi.stubGlobal('fetch', b.fetchMock);
    return render(
      <MemoryRouter>
        <AuthContext.Provider value={value}>
          <ManagedDevices assigned={list} />
        </AuthContext.Provider>
      </MemoryRouter>,
    );
  }

  it('puts the Device Management detail on the assigned entry of the same id, and lists any other managed device after', async () => {
    const b = createBackend();
    dm(b, 'GET', '/capabilities', json(caps([devCaps({ device_id: 'dev-1' }), devCaps({ device_id: 'dev-9', principals: ['fleet_owner'] })])));
    dm(b, 'GET', '/jobs', json({ jobs: [] }));
    dm(b, 'GET', '/devices/dev-1', json(device));
    dm(b, 'GET', '/devices/dev-9', json(device));
    mountWith(b, [assigned('dev-1', 'Desk companion'), assigned('dev-2', 'Pocket companion')]);
    await settle();
    const lists = screen.getAllByRole('list');
    expect(lists).toHaveLength(1);
    const items = within(lists[0]!).getAllByRole('listitem');
    expect(items.map((li) => li.querySelector('.node-label')?.textContent)).toEqual(['Desk companion', 'Pocket companion', 'Companion dev-9']);
    // An assigned device: its name and its role, reachability and battery on one row line.
    expect(items[1]!.querySelector('.row-line')?.textContent).toBe('Pocket companion companion · online · battery 80%'); // a gap, so the two are not read as one word
    // The matched entry carries the detail and the health read; the unmatched assigned one carries neither.
    expect(within(items[0]!).getByText('assigned to you')).toBeInTheDocument();
    expect(within(items[0]!).getByRole('button', { name: 'Read health' })).toBeInTheDocument();
    expect(within(items[1]!).queryByText('assigned to you')).toBeNull();
    expect(within(items[1]!).queryByRole('button')).toBeNull();
    expect(within(items[2]!).getByText('in a fleet you own')).toBeInTheDocument();
    // Each device once.
    expect(screen.queryByText('Companion dev-1')).toBeNull();
  });

  it('still lists the assigned devices when the Backend does not serve device management', async () => {
    const b = createBackend();
    dm(b, 'GET', '/capabilities', () => new Response('Not Found', { status: 404 }));
    mountWith(b, [assigned('dev-1', 'Desk companion')]);
    await settle();
    expect(screen.getByText('This Backend does not offer device management yet.')).toBeInTheDocument();
    expect(screen.getByText('Desk companion')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('says empty only when neither API lists a device', async () => {
    const b = createBackend();
    dm(b, 'GET', '/capabilities', json(caps([])));
    dm(b, 'GET', '/jobs', json({ jobs: [] }));
    mountWith(b, [assigned('dev-1', 'Desk companion')]);
    await settle();
    expect(screen.queryByText('No devices')).toBeNull();
    expect(screen.getByText('Desk companion')).toBeInTheDocument();
  });
});

describe('managed devices: health read', () => {
  it('reads health once, follows the job and shows what the device reported', async () => {
    const b = createBackend();
    deviceUser(b);
    dm(b, 'POST', '/devices/dev-1/reads', json(readAccepted, 202));
    dm(b, 'GET', '/jobs/job-1', json(healthJob('dispatched')), json(healthJob('succeeded', { outcome: { reason: 'device_final', device_status: 'result', at: 1 }, result: { kind: 'health', battery_pct: 88, uptime_s: 120, nested: { x: 1 } } as DmJob['result'] })));
    mount(b);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Read health' }));
    await settle();
    expect(screen.getByText('Health read: accepted')).toBeInTheDocument();
    await settle(HEALTH_POLL_MS);
    expect(screen.getByText('Health read: dispatched')).toBeInTheDocument();
    await settle(HEALTH_POLL_MS);
    expect(screen.getByText('Health read: succeeded (device_final)')).toBeInTheDocument();
    expect(screen.getByText('battery_pct')).toBeInTheDocument();
    expect(screen.getByText('88')).toBeInTheDocument();
    expect(screen.getByText('uptime_s')).toBeInTheDocument();
    expect(screen.queryByText('nested')).toBeNull();
    await settle(HEALTH_POLL_MS * 3);
    expect(b.count(`GET ${DM_BASE}/jobs/job-1`)).toBe(2);
    expect(b.count(`POST ${DM_BASE}/devices/dev-1/reads`)).toBe(1);
  });

  it('completes a read under StrictMode, whose effect replay must not leave the view deaf to answers', async () => {
    const b = createBackend();
    deviceUser(b);
    dm(b, 'POST', '/devices/dev-1/reads', json(readAccepted, 202));
    dm(b, 'GET', '/jobs/job-1', json(healthJob('succeeded', { outcome: { reason: 'device_final', device_status: 'result', at: 1 }, result: { kind: 'health', battery_pct: 61 } as DmJob['result'] })));
    mount(b, { strict: true });
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Read health' }));
    await settle();
    expect(screen.getByText('Health read: accepted')).toBeInTheDocument();
    await settle(HEALTH_POLL_MS);
    expect(screen.getByText('Health read: succeeded (device_final)')).toBeInTheDocument();
    expect(screen.getByText('61')).toBeInTheDocument();
    expect(b.count(`POST ${DM_BASE}/devices/dev-1/reads`)).toBe(1);
  });

  it('stops following the job when the view goes away', async () => {
    const b = createBackend();
    deviceUser(b);
    dm(b, 'POST', '/devices/dev-1/reads', json(readAccepted, 202));
    dm(b, 'GET', '/jobs/job-1', json(healthJob('dispatched')));
    const view = mount(b);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Read health' }));
    await settle();
    view.unmount();
    await settle(HEALTH_POLL_MS * 5);
    expect(b.count(`GET ${DM_BASE}/jobs/job-1`)).toBe(0);
  });

  it('stops following the job when the view goes away while a job read is in flight', async () => {
    const b = createBackend();
    deviceUser(b);
    dm(b, 'POST', '/devices/dev-1/reads', json(readAccepted, 202));
    let answer: (r: Response) => void = () => {};
    const held = (() => new Promise<Response>((resolve) => (answer = resolve))) as unknown as () => Response;
    dm(b, 'GET', '/jobs/job-1', held, json(healthJob('dispatched')));
    const view = mount(b);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Read health' }));
    await settle(HEALTH_POLL_MS);
    expect(b.count(`GET ${DM_BASE}/jobs/job-1`)).toBe(1);
    view.unmount();
    answer(json(healthJob('dispatched'))());
    await settle(HEALTH_POLL_MS * 5);
    expect(b.count(`GET ${DM_BASE}/jobs/job-1`)).toBe(1);
  });

  it('stops polling after its limit and looks again only on request', async () => {
    const b = createBackend();
    deviceUser(b);
    dm(b, 'POST', '/devices/dev-1/reads', json(readAccepted, 202));
    dm(b, 'GET', '/jobs/job-1', json(healthJob('dispatched')));
    mount(b);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Read health' }));
    await settle(HEALTH_POLL_LIMIT_MS + HEALTH_POLL_MS * 2);
    const polled = b.count(`GET ${DM_BASE}/jobs/job-1`);
    expect(polled).toBeLessThanOrEqual(HEALTH_POLL_LIMIT_MS / HEALTH_POLL_MS + 1);
    await settle(HEALTH_POLL_MS * 5);
    expect(b.count(`GET ${DM_BASE}/jobs/job-1`)).toBe(polled);
    fireEvent.click(screen.getByRole('button', { name: 'Look again' }));
    await settle(HEALTH_POLL_MS);
    expect(b.count(`GET ${DM_BASE}/jobs/job-1`)).toBe(polled + 1);
    expect(b.count(`POST ${DM_BASE}/devices/dev-1/reads`)).toBe(1);
  });

  it('on an unknown outcome checks again with the same key, never a new read', async () => {
    const b = createBackend();
    deviceUser(b);
    dm(
      b,
      'POST',
      '/devices/dev-1/reads',
      () => {
        throw new TypeError('network down');
      },
      json(readAccepted, 200),
    );
    dm(b, 'GET', '/jobs/job-1', json(healthJob('succeeded', { result: { kind: 'health' } })));
    mount(b);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Read health' }));
    await settle();
    expect(screen.getByText('It is not known whether the Backend received the health read.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Read health' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await settle();
    const posts = b.callsTo(`POST ${DM_BASE}/devices/dev-1/reads`);
    expect(posts).toHaveLength(2);
    expect(posts[1]!.headers.get('Idempotency-Key')).toBe(posts[0]!.headers.get('Idempotency-Key'));
  });

  it('shows a refusal and starts a new read with a new key', async () => {
    const b = createBackend();
    deviceUser(b);
    dm(b, 'POST', '/devices/dev-1/reads', json({ code: 'device_busy', message: 'Three reads are open on this device.', request_id: 'req-6', retryable: false }, 409), json(readAccepted, 202));
    dm(b, 'GET', '/jobs/job-1', json(healthJob('succeeded')));
    mount(b);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Read health' }));
    await settle();
    expect(screen.getByText('Health read refused')).toBeInTheDocument();
    expect(screen.getByText('Three reads are open on this device.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Read health' }));
    await settle();
    const posts = b.callsTo(`POST ${DM_BASE}/devices/dev-1/reads`);
    expect(posts).toHaveLength(2);
    expect(posts[1]!.headers.get('Idempotency-Key')).not.toBe(posts[0]!.headers.get('Idempotency-Key'));
  });

  it('says when the result is withheld', async () => {
    const b = createBackend();
    deviceUser(b);
    dm(b, 'POST', '/devices/dev-1/reads', json({ ...readAccepted, job: healthJob('succeeded', { result: null, result_withheld: true }) }, 202));
    mount(b);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Read health' }));
    await settle();
    expect(screen.getByText('The result is withheld: you no longer have access to this device.')).toBeInTheDocument();
  });
});
