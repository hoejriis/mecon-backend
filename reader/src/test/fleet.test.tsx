import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { createApiClient } from '../api/client';
import { DM_BASE, type DmCapabilities, type DmDevice, type DmDeviceCapabilities } from '../api/deviceManagement';
import { AuthContext, type AuthValue } from '../auth/AuthContext';
import { Shell } from '../App';
import { GET_DEVICE_CONCURRENCY } from '../fleet/inventory';
import device from '../../../contracts/device-management/v1/fixtures/device.json';
import { createBackend, json, sessionWith, type Backend } from './backend';

type Op = DmDeviceCapabilities['operations'][number];
const op = (operation: Op['operation'], availability: Op['availability'] = 'available', allowed = true): Op => ({ operation, allowed, availability });
const OWNER_OPS = [op('device.read'), op('health.read'), op('logs.read', 'unsupported')];

function devCaps(device_id: string, fleet_id: string, over: Partial<DmDeviceCapabilities> = {}): DmDeviceCapabilities {
  return { device_id, fleet_id, role: 'companion', principals: ['fleet_owner'], needs_recovery: false, operations: OWNER_OPS, ...over } as DmDeviceCapabilities;
}

function capsOf(devices: DmDeviceCapabilities[], caller: Partial<DmCapabilities['caller']> = {}): DmCapabilities {
  return {
    contract: 'mecon-device-management/1.0.0-draft.4',
    caller: { user_id: 'u-owner-a', is_admin: false, owned_fleets: ['fl-a', 'fl-b'], ...caller },
    features: [],
    devices,
  } as DmCapabilities;
}

const view = (device_id: string, fleet_id: string, over: Partial<DmDevice> = {}): DmDevice =>
  ({ ...(device as unknown as DmDevice), device_id, fleet_id, ...over }) as DmDevice;

const OWNER_DEVICES = [
  devCaps('dev-1', 'fl-a'),
  devCaps('dev-2', 'fl-a', { role: 'repeater' }),
  devCaps('dev-3', 'fl-b', { role: 'repeater', needs_recovery: true }),
  // Assigned to the caller in a fleet they do not own: not in their fleet.
  devCaps('dev-x', 'fl-z', { principals: ['assigned_user'] }),
];
const VIEWS: Record<string, DmDevice> = {
  'dev-1': view('dev-1', 'fl-a', { firmware_version: '0.3.20', online: true }),
  'dev-2': view('dev-2', 'fl-a', { role: 'repeater', firmware_version: '0.3.9', online: false, hardware: 'hw-b' }),
  'dev-3': view('dev-3', 'fl-b', {
    role: 'repeater',
    firmware_version: '0.4.1',
    online: true,
    needs_recovery: true,
    update: { job_id: 'job-7', release_id: 'rel-2', phase: 'transferring' },
  }),
};

const dm = (b: Backend, path: string, ...r: Array<() => Response>) => b.on(`GET ${DM_BASE}${path}`, ...r);
const dmCalls = (b: Backend) => b.calls.filter((c) => c.path.startsWith(DM_BASE));
const deviceReads = (b: Backend) => dmCalls(b).filter((c) => c.path.startsWith(`${DM_BASE}/devices/`));

const OWNER = { fleet: 'available', admin: 'unavailable' } as const;
const ADMIN = { fleet: 'unavailable', admin: 'available' } as const;

function mount(b: Backend, path = '/fleet', roles: Record<string, string> = OWNER) {
  const session = sessionWith(roles as never);
  const api = createApiClient({ fetchImpl: b.fetchMock as unknown as typeof fetch, initialCapabilities: session.capabilities });
  const value = {
    status: 'signedIn',
    session,
    devices: { status: 'idle' },
    api,
    refreshSession: async () => null,
    loadDevices: async () => {},
  } as unknown as AuthValue;
  // The workspace builds its client on the global fetch; route that to the fake Backend as well.
  vi.stubGlobal('fetch', b.fetchMock);
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AuthContext.Provider value={value}>
        <Shell />
      </AuthContext.Provider>
    </MemoryRouter>,
  );
}

function owner(b: Backend, devices = OWNER_DEVICES, views = VIEWS) {
  dm(b, '/capabilities', json(capsOf(devices)));
  for (const [id, v] of Object.entries(views)) dm(b, `/devices/${id}`, json(v));
}

const sidebar = () => within(screen.getByRole('region', { name: 'Devices' }));
const sidebarIds = () => sidebar().queryAllByRole('link').map((l) => l.querySelector('.conv-title')!.textContent);
const chip = (name: string) => within(screen.getByRole('group', { name: 'Filter devices' })).getByRole('button', { name });
const table = () => screen.getByRole('table');
const tableIds = () => within(table()).getAllByRole('rowheader').map((h) => h.textContent);
const rowOf = (id: string) => within(table()).getByRole('rowheader', { name: id }).closest('tr')!;
const cells = (id: string) => within(rowOf(id)).getAllByRole('cell').map((c) => c.textContent);
const loaded = () => waitFor(() => expect(screen.queryAllByText('Loading…')).toHaveLength(0));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('fleet workspace: who sees what', () => {
  it('an owner of two fleets gets a fleet selector, and the selector filters the list and the table', async () => {
    const b = createBackend();
    owner(b);
    const user = userEvent.setup();
    mount(b);
    await loaded();
    expect(sidebarIds()).toEqual(['dev-1', 'dev-2', 'dev-3']);
    expect(tableIds()).toEqual(['dev-1', 'dev-2', 'dev-3']);
    // A device merely assigned to the caller in another fleet is not read at all.
    expect(deviceReads(b).map((c) => c.path)).not.toContain(`${DM_BASE}/devices/dev-x`);
    const select = screen.getByRole('combobox', { name: 'Fleet' });
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['All fleets', 'fl-a', 'fl-b']);
    await user.selectOptions(select, 'fl-b');
    expect(sidebarIds()).toEqual(['dev-3']);
    expect(tableIds()).toEqual(['dev-3']);
    await user.selectOptions(select, 'fl-a');
    expect(sidebarIds()).toEqual(['dev-1', 'dev-2']);
    expect(tableIds()).toEqual(['dev-1', 'dev-2']);
    await user.selectOptions(select, 'All fleets');
    expect(tableIds()).toEqual(['dev-1', 'dev-2', 'dev-3']);
  });

  it('an owner of one fleet gets no fleet selector', async () => {
    const b = createBackend();
    dm(b, '/capabilities', json(capsOf([devCaps('dev-1', 'fl-a')], { owned_fleets: ['fl-a'] })));
    dm(b, '/devices/dev-1', json(VIEWS['dev-1']));
    mount(b);
    await loaded();
    expect(sidebarIds()).toEqual(['dev-1']);
    expect(screen.queryByRole('combobox', { name: 'Fleet' })).toBeNull();
  });

  it('an Instance Admin who owns no fleet gets an honest empty state and no device read', async () => {
    const b = createBackend();
    dm(b, '/capabilities', json(capsOf([], { user_id: 'u-admin', is_admin: true, owned_fleets: [] })));
    mount(b, '/fleet', ADMIN);
    expect(await screen.findByText('You own no fleet')).toBeInTheDocument();
    expect(screen.getByText(/As an Instance Admin you have no right over fleet devices/)).toBeInTheDocument();
    expect(screen.queryByRole('table')).toBeNull();
    expect(deviceReads(b)).toEqual([]);
  });

  it('an owner whose fleets are empty is told so, not refused', async () => {
    const b = createBackend();
    dm(b, '/capabilities', json(capsOf([], { owned_fleets: ['fl-a'] })));
    mount(b);
    expect(await screen.findByText('No devices in your fleets')).toBeInTheDocument();
  });

  it('a Device User has no Fleet tab, and a direct /fleet is refused without any read', () => {
    const b = createBackend();
    mount(b, '/fleet', { fleet: 'unavailable', admin: 'unavailable' });
    expect(screen.queryByRole('link', { name: 'Fleet' })).toBeNull();
    expect(screen.getByRole('heading', { level: 1, name: 'Fleet' })).toBeInTheDocument();
    expect(screen.getByText('Fleet is not available to your account')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Devices' })).toBeNull();
    expect(dmCalls(b)).toEqual([]);
  });

  it('a Backend that does not serve device management shows "not served", never an empty fleet', async () => {
    const b = createBackend();
    dm(b, '/capabilities', () => new Response('Not Found', { status: 404 }));
    mount(b);
    expect(await screen.findByText('Not served')).toBeInTheDocument();
    expect(screen.queryByText(/No devices|You own no fleet/)).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('makes no read while offline, and says so', () => {
    const b = createBackend();
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    mount(b);
    expect(screen.getByText('You are offline')).toBeInTheDocument();
    expect(dmCalls(b)).toEqual([]);
  });

  it('a refused capabilities read is shown as a refusal, never an empty fleet', async () => {
    const b = createBackend();
    dm(b, '/capabilities', json({ code: 'forbidden', message: 'Not your fleet', request_id: 'req-9', retryable: false }, 403));
    mount(b);
    expect(await screen.findByText('Refused')).toBeInTheDocument();
    expect(screen.getByText(/Not your fleet/)).toBeInTheDocument();
    expect(screen.queryByText(/No devices|You own no fleet/)).toBeNull();
  });

  it('a failed capabilities read is an error with its request id, and tries again on request', async () => {
    const b = createBackend();
    dm(b, '/capabilities', json({ code: 'unavailable', message: 'Backend busy', request_id: 'req-4', retryable: true }, 503), json(capsOf(OWNER_DEVICES)));
    for (const [id, v] of Object.entries(VIEWS)) dm(b, `/devices/${id}`, json(v));
    const user = userEvent.setup();
    mount(b);
    expect(await screen.findByText('Backend busy')).toBeInTheDocument();
    expect(screen.getByText('Request ID: req-4')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await loaded();
    expect(sidebarIds()).toEqual(['dev-1', 'dev-2', 'dev-3']);
  });
});

describe('fleet workspace: the overview table', () => {
  it('shows the device view\'s columns and "not reported" for what the contract does not carry', async () => {
    const b = createBackend();
    owner(b);
    mount(b);
    await loaded();
    const heads = within(table()).getAllByRole('columnheader').map((h) => h.textContent);
    expect(heads).toEqual([
      'Device', 'Fleet', 'Role', 'Last known state', 'Firmware', 'Update', 'Needs recovery',
      'Last heard', 'Battery', 'Uptime', 'Packets',
    ]);
    expect(cells('dev-1')).toEqual(['fl-a', 'Companion', 'Online when last known', '0.3.20', 'None open', 'No',
      'not reported', 'not reported', 'not reported', 'not reported']);
    expect(cells('dev-2')).toEqual(['fl-a', 'Repeater', 'Offline when last known', '0.3.9', 'None open', 'No',
      'not reported', 'not reported', 'not reported', 'not reported']);
    expect(cells('dev-3').slice(0, 6)).toEqual(['fl-b', 'Repeater', 'Online when last known', '0.4.1', 'In progress: transferring', 'Yes']);
    // The name column is the pinned row header.
    expect(within(rowOf('dev-1')).getByRole('rowheader')).toHaveClass('pinned');
  });

  it('sorts by a column, both ways, comparing versions as numbers', async () => {
    const b = createBackend();
    owner(b);
    const user = userEvent.setup();
    mount(b);
    await loaded();
    const firmware = within(table()).getByRole('button', { name: 'Firmware' });
    await user.click(firmware);
    expect(tableIds()).toEqual(['dev-2', 'dev-1', 'dev-3']);
    expect(firmware.closest('th')).toHaveAttribute('aria-sort', 'ascending');
    await user.click(firmware);
    expect(tableIds()).toEqual(['dev-3', 'dev-1', 'dev-2']);
    expect(firmware.closest('th')).toHaveAttribute('aria-sort', 'descending');
    await user.click(within(table()).getByRole('button', { name: 'Last known state' }));
    expect(tableIds()).toEqual(['dev-2', 'dev-1', 'dev-3']);
    await user.click(within(table()).getByRole('button', { name: 'Device' }));
    expect(tableIds()).toEqual(['dev-1', 'dev-2', 'dev-3']);
    await user.click(within(table()).getByRole('button', { name: 'Device' }));
    expect(tableIds()).toEqual(['dev-3', 'dev-2', 'dev-1']);
  });

  it('searches by device, role, hardware and firmware, and filters by state', async () => {
    const b = createBackend();
    owner(b);
    const user = userEvent.setup();
    mount(b);
    await loaded();
    const search = screen.getByRole('searchbox', { name: 'Search' });
    await user.type(search, 'repeater');
    expect(sidebarIds()).toEqual(['dev-2', 'dev-3']);
    expect(tableIds()).toEqual(['dev-2', 'dev-3']);
    await user.clear(search);
    await user.type(search, '0.3.2');
    expect(sidebarIds()).toEqual(['dev-1']);
    await user.clear(search);
    await user.type(search, 'HW-B');
    expect(sidebarIds()).toEqual(['dev-2']);
    await user.clear(search);
    await user.type(search, 'nothing-like-this');
    expect(sidebarIds()).toEqual([]);
    expect(screen.getAllByText('No matching devices').length).toBeGreaterThan(0);
    await user.clear(search);

    await user.click(chip('Offline when last known'));
    expect(sidebarIds()).toEqual(['dev-2']);
    await user.click(chip('Online when last known'));
    expect(sidebarIds()).toEqual(['dev-1', 'dev-3']);
    await user.click(chip('Needs recovery'));
    expect(sidebarIds()).toEqual(['dev-3']);
    await user.click(chip('Not read'));
    expect(sidebarIds()).toEqual([]);
    await user.click(chip('All'));
    expect(sidebarIds()).toEqual(['dev-1', 'dev-2', 'dev-3']);
  });

  it('tells unsupported, not offered, refused and unknown apart from a value', async () => {
    const b = createBackend();
    const devices = [
      devCaps('dev-1', 'fl-a'),
      devCaps('dev-u', 'fl-a', { operations: [{ ...op('device.read', 'unsupported'), reason: 'Stock firmware' }] }),
      devCaps('dev-n', 'fl-a', { operations: [op('health.read')] }),
      devCaps('dev-r', 'fl-a'),
      devCaps('dev-e', 'fl-a'),
    ];
    dm(b, '/capabilities', json(capsOf(devices, { owned_fleets: ['fl-a'] })));
    dm(b, '/devices/dev-1', json(VIEWS['dev-1']));
    dm(b, '/devices/dev-r', json({ code: 'forbidden', message: 'No longer yours', request_id: 'req-r', retryable: false }, 403));
    dm(b, '/devices/dev-e', json({ code: 'unavailable', message: 'Try later', request_id: 'req-e', retryable: true }, 503));
    const user = userEvent.setup();
    mount(b);
    await loaded();
    // A device with no allowed or supported device read is never asked.
    expect(deviceReads(b).map((c) => c.path).sort()).toEqual([`${DM_BASE}/devices/dev-1`, `${DM_BASE}/devices/dev-e`, `${DM_BASE}/devices/dev-r`]);
    expect(cells('dev-1')[2]).toBe('Online when last known');
    expect(cells('dev-u').slice(2, 5)).toEqual(['Unsupported', 'Unsupported', 'Unsupported']);
    expect(cells('dev-n').slice(2, 5)).toEqual(['Not offered', 'Not offered', 'Not offered']);
    expect(cells('dev-r').slice(2, 5)).toEqual(['Refused', 'Refused', 'Refused']);
    expect(cells('dev-e').slice(2, 5)).toEqual(['Unknown', 'Unknown', 'Unknown']);
    // The columns the contract does not carry say so on every row, whatever the read did.
    for (const id of ['dev-1', 'dev-u', 'dev-n', 'dev-r', 'dev-e']) expect(cells(id).slice(6)).toEqual(Array(4).fill('not reported'));
    // The failed rows say why in the list; the others still render.
    expect(sidebar().getByText(/No longer yours/)).toBeInTheDocument();
    expect(sidebar().getByText(/Try later/)).toBeInTheDocument();
    await user.click(chip('Not read'));
    expect(sidebarIds()).toEqual(['dev-e', 'dev-n', 'dev-r', 'dev-u']);
  });

  it('marks a value stale when reading it again fails, and never as current', async () => {
    const b = createBackend();
    dm(b, '/capabilities', json(capsOf([devCaps('dev-1', 'fl-a')], { owned_fleets: ['fl-a'] })));
    dm(b, '/devices/dev-1', json(VIEWS['dev-1']), json({ code: 'unavailable', message: 'Busy', request_id: 'req-s', retryable: true }, 503));
    const user = userEvent.setup();
    mount(b);
    await loaded();
    expect(cells('dev-1')[2]).toBe('Online when last known');
    await user.click(screen.getByRole('button', { name: 'Read again' }));
    await waitFor(() => expect(cells('dev-1')[2]).toBe('Online when last known (stale)'));
    expect(cells('dev-1')[3]).toBe('0.3.20 (stale)');
    expect(sidebar().getByText(/Read again failed: Busy/)).toBeInTheDocument();
  });
});

describe('fleet workspace: device reads', () => {
  it('reads at most 4 devices at a time, and every device in the end', async () => {
    const b = createBackend();
    const ids = Array.from({ length: 10 }, (_, i) => `dev-${String(i).padStart(2, '0')}`);
    dm(b, '/capabilities', json(capsOf(ids.map((id) => devCaps(id, 'fl-a')), { owned_fleets: ['fl-a'] })));
    let inFlight = 0;
    let peak = 0;
    const waiting: Array<() => void> = [];
    for (const id of ids) {
      dm(b, `/devices/${id}`, (() => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        return new Promise<Response>((resolve) => {
          waiting.push(() => {
            inFlight--;
            resolve(json(view(id, 'fl-a'))());
          });
        });
      }) as unknown as () => Response);
    }
    mount(b);
    expect(GET_DEVICE_CONCURRENCY).toBe(4);
    await waitFor(() => expect(waiting).toHaveLength(4));
    // Nothing more starts until one answers.
    await new Promise((r) => setTimeout(r, 20));
    expect(deviceReads(b)).toHaveLength(4);
    let answered = 0;
    while (answered < ids.length) {
      await waitFor(() => expect(waiting.length).toBeGreaterThan(answered));
      waiting[answered++]!();
    }
    await loaded();
    expect(peak).toBe(4);
    expect(deviceReads(b)).toHaveLength(ids.length);
    expect(tableIds()).toEqual(ids);
  });

  it('a device whose read fails shows its error, and the others render', async () => {
    const b = createBackend();
    owner(b, OWNER_DEVICES, { ...VIEWS, 'dev-2': undefined as never });
    dm(b, '/devices/dev-2', json({ code: 'unavailable', message: 'Device read failed', request_id: 'req-2', retryable: true }, 503));
    const user = userEvent.setup();
    mount(b);
    await loaded();
    expect(cells('dev-1')[3]).toBe('0.3.20');
    expect(cells('dev-3')[3]).toBe('0.4.1');
    expect(cells('dev-2')[3]).toBe('Unknown');
    expect(sidebar().getByText('Could not read the device: Device read failed')).toBeInTheDocument();
    await user.click(sidebar().getByRole('link', { name: /dev-2/ }));
    expect(await screen.findByText('Could not read the device')).toBeInTheDocument();
    expect(screen.getByText('Request ID: req-2')).toBeInTheDocument();
  });
});

describe('fleet workspace: layout and device page', () => {
  it('splits list and overview on a wide screen, and drills down with Back on a phone', async () => {
    const b = createBackend();
    owner(b);
    const user = userEvent.setup();
    const { container } = mount(b);
    await loaded();
    const split = () => container.querySelector('section.split.fleet')!;
    const pane = screen.getByTestId('fleet-list-pane');
    // No device selected: the detail pane is the overview (shown beside the list on a wide screen; CSS hides it on a phone).
    expect(split()).not.toHaveClass('has-detail');
    expect(within(screen.getByRole('region', { name: 'Fleet detail' })).getByRole('table')).toBeInTheDocument();

    await user.click(sidebar().getByRole('link', { name: /dev-3/ }));
    // A device selected: has-detail, which on a phone hides the list and shows the device with Back.
    expect(split()).toHaveClass('has-detail');
    expect(screen.getByRole('heading', { level: 2, name: 'dev-3' })).toBeInTheDocument();
    expect(sidebar().getByRole('link', { name: /dev-3/ })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByTestId('fleet-list-pane')).toBe(pane);

    await user.click(screen.getByRole('link', { name: 'Back to fleet' }));
    expect(split()).not.toHaveClass('has-detail');
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(screen.getByTestId('fleet-list-pane')).toBe(pane);
  });

  it('a device page shows the device view and says what is not in this version', async () => {
    const b = createBackend();
    owner(b);
    mount(b, '/fleet/d/dev-3');
    expect(await screen.findByRole('heading', { level: 2, name: 'dev-3' })).toBeInTheDocument();
    await loaded();
    const fields = within(screen.getByRole('list', { name: 'Device' }));
    expect(fields.getByText('0.4.1 (as the device reported it)')).toBeInTheDocument();
    expect(fields.getByText(/Online when the Backend last knew it; the time is not reported/)).toBeInTheDocument();
    expect(fields.getByText('In progress: transferring (release rel-2, job job-7)')).toBeInTheDocument();
    expect(screen.getByText('This device needs a recovery (a UF2 copy) before it can be updated.')).toBeInTheDocument();
    const unreported = within(screen.getByRole('list', { name: 'Not reported' }));
    expect(unreported.getAllByText('not reported')).toHaveLength(4);
    for (const title of ['Health', 'Log', 'Console', 'Advanced']) {
      const summary = screen.getByText(title, { selector: 'summary' });
      expect(summary.closest('details')).not.toHaveAttribute('open');
    }
    expect(screen.getByText('Health reads come in a later version of the Fleet workspace.')).toBeInTheDocument();
    expect(screen.getByText('This device does not support a log read.')).toBeInTheDocument();
    expect(screen.getByText(/Not offered by this Backend: device management has no console operation/)).toBeInTheDocument();
  });

  it('a device outside the caller\'s fleets is not shown as one of theirs', async () => {
    const b = createBackend();
    owner(b);
    mount(b, '/fleet/d/dev-x');
    expect(await screen.findByText('Device not in your fleets')).toBeInTheDocument();
    expect(deviceReads(b).map((c) => c.path)).not.toContain(`${DM_BASE}/devices/dev-x`);
  });

  it('a refused device read is shown as a refusal on its page', async () => {
    const b = createBackend();
    owner(b, OWNER_DEVICES, { ...VIEWS, 'dev-1': undefined as never });
    dm(b, '/devices/dev-1', json({ code: 'not_found', message: 'Gone', request_id: 'req-g', retryable: false }, 404));
    mount(b, '/fleet/d/dev-1');
    expect(await screen.findByText('The Backend refused the device read: Gone')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Device' })).toBeNull();
  });
});
