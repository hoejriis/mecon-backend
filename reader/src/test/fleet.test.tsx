import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { createApiClient } from '../api/client';
import { DM_BASE, type DmCapabilities, type DmDevice, type DmDeviceCapabilities, type DmFleetSummary, type DmInventoryItem } from '../api/deviceManagement';
import { AuthContext, type AuthValue } from '../auth/AuthContext';
import { Shell } from '../App';
import { formatBackendTime, GET_DEVICE_CONCURRENCY, INVENTORY_PAGE_CAP } from '../fleet/inventory';
import device from '../../../contracts/device-management/v1/fixtures/device.json';
import fleetInventory from '../../../contracts/device-management/v1/fixtures/fleet-inventory.json';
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
/** A fake Backend that, unless a test routes the list of fleets, is an older one without the fleet reads. */
function backend(): Backend {
  const b = createBackend();
  dm(b, '/fleets', () => new Response('Not Found', { status: 404 }));
  return b;
}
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
  for (const [id, v] of Object.entries(views)) {
    dm(b, `/devices/${id}`, json(v));
    // The device page reads the caller's jobs on the device.
    dm(b, `/jobs?device_id=${id}`, json({ jobs: [] }));
  }
}

const sidebar = () => within(screen.getByRole('region', { name: 'Devices' }));
const sidebarIds = () => sidebar().queryAllByRole('link').map((l) => l.querySelector('.conv-title')!.textContent);
const chip = (name: string) => within(screen.getByRole('group', { name: 'Filter devices' })).getByRole('button', { name });
const table = () => screen.getByRole('table');
const tableIds = () => within(table()).getAllByRole('rowheader').map((h) => h.textContent);
const rowOf = (id: string) => within(table()).getByRole('rowheader', { name: id }).closest('tr')!;
const cells = (id: string) => within(rowOf(id)).getAllByRole('cell').map((c) => c.textContent);
// Loaded: the page is up (the list, or the device page's fields) and nothing is still loading. No
// "Loading…" alone is not enough: it is also true before the session and the first read have started.
const loaded = () =>
  waitFor(() => {
    expect(screen.queryByRole('region', { name: 'Devices' }) ?? screen.queryByRole('list', { name: 'Device' })).not.toBeNull();
    expect(screen.queryAllByText('Loading…')).toHaveLength(0);
  });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('fleet workspace: who sees what', () => {
  it('an owner of two fleets gets a fleet selector, and the selector filters the list and the table', async () => {
    const b = backend();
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
    const b = backend();
    dm(b, '/capabilities', json(capsOf([devCaps('dev-1', 'fl-a')], { owned_fleets: ['fl-a'] })));
    dm(b, '/devices/dev-1', json(VIEWS['dev-1']));
    mount(b);
    await loaded();
    expect(sidebarIds()).toEqual(['dev-1']);
    expect(screen.queryByRole('combobox', { name: 'Fleet' })).toBeNull();
  });

  it('an Instance Admin who owns no fleet gets an honest empty state and no device read', async () => {
    const b = backend();
    dm(b, '/capabilities', json(capsOf([], { user_id: 'u-admin', is_admin: true, owned_fleets: [] })));
    mount(b, '/fleet', ADMIN);
    expect(await screen.findByText('You own no fleet')).toBeInTheDocument();
    expect(screen.getByText(/As an Instance Admin you have no right over fleet devices/)).toBeInTheDocument();
    expect(screen.queryByRole('table')).toBeNull();
    expect(deviceReads(b)).toEqual([]);
  });

  it('an owner whose fleets are empty is told so, not refused', async () => {
    const b = backend();
    dm(b, '/capabilities', json(capsOf([], { owned_fleets: ['fl-a'] })));
    mount(b);
    expect(await screen.findByText('No devices in your fleets')).toBeInTheDocument();
  });

  it('a Device User has no Fleet tab, and a direct /fleet is refused without any read', () => {
    const b = backend();
    mount(b, '/fleet', { fleet: 'unavailable', admin: 'unavailable' });
    expect(screen.queryByRole('link', { name: 'Fleet' })).toBeNull();
    expect(screen.getByRole('heading', { level: 1, name: 'Fleet' })).toBeInTheDocument();
    expect(screen.getByText('Fleet is not available to your account')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Devices' })).toBeNull();
    expect(dmCalls(b)).toEqual([]);
  });

  it('a Backend that does not serve device management shows "not served", never an empty fleet', async () => {
    const b = backend();
    dm(b, '/capabilities', () => new Response('Not Found', { status: 404 }));
    mount(b);
    expect(await screen.findByText('Not served')).toBeInTheDocument();
    expect(screen.queryByText(/No devices|You own no fleet/)).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('makes no read while offline, and says so', () => {
    const b = backend();
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    mount(b);
    expect(screen.getByText('You are offline')).toBeInTheDocument();
    expect(dmCalls(b)).toEqual([]);
  });

  it('a refused capabilities read is shown as a refusal, never an empty fleet', async () => {
    const b = backend();
    dm(b, '/capabilities', json({ code: 'forbidden', message: 'Not your fleet', request_id: 'req-9', retryable: false }, 403));
    mount(b);
    expect(await screen.findByText('Refused')).toBeInTheDocument();
    expect(screen.getByText(/Not your fleet/)).toBeInTheDocument();
    expect(screen.queryByText(/No devices|You own no fleet/)).toBeNull();
  });

  it('a failed capabilities read is an error with its request id, and tries again on request', async () => {
    const b = backend();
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
    const b = backend();
    owner(b);
    mount(b);
    await loaded();
    const heads = within(table()).getAllByRole('columnheader').map((h) => h.textContent);
    expect(heads).toEqual([
      'Device', 'Fleet', 'Role', 'Last known state', 'Firmware', 'Update', 'Needs recovery',
      'Last heard by the Backend', 'Battery', 'Uptime', 'Packets (24 h / 7 d / total)',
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
    const b = backend();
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
    const b = backend();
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
    const b = backend();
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
    const b = backend();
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
    const b = backend();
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
    const b = backend();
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
    const b = backend();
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

  it('on a phone the list has an entry to Add device and Fleet actions, opened as a drill-down with Back', async () => {
    const b = backend();
    owner(b);
    const user = userEvent.setup();
    const { container } = mount(b);
    await loaded();
    const split = () => container.querySelector('section.split.fleet')!;
    const pane = screen.getByTestId('fleet-list-pane');
    const entryName = 'Add device and fleet actions';
    // Two fleets and none chosen: the overview has no one fleet to act on, so there is no entry yet.
    expect(within(pane).queryByRole('link', { name: entryName })).toBeNull();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Fleet' }), 'fl-a');
    const entry = within(pane).getByRole('link', { name: entryName });
    expect(entry).toHaveAttribute('href', '/fleet/overview');
    expect(split()).not.toHaveClass('has-detail');

    await user.click(entry);
    // The detail pane shows the overview with both sections, under a Back link; the list pane stays mounted.
    expect(split()).toHaveClass('has-detail');
    const detail = within(screen.getByRole('region', { name: 'Fleet detail' }));
    expect(detail.getByRole('region', { name: 'Add device' })).toBeInTheDocument();
    expect(detail.getByRole('heading', { name: 'Fleet actions' })).toBeInTheDocument();
    expect(detail.getByRole('link', { name: 'Back to fleet' })).toHaveAttribute('href', '/fleet');
    expect(screen.getByTestId('fleet-list-pane')).toBe(pane);

    await user.click(detail.getByRole('link', { name: 'Back to fleet' }));
    expect(split()).not.toHaveClass('has-detail');
    expect(within(pane).getByRole('link', { name: entryName })).toBeInTheDocument();
  });

  it('an owner of one fleet with no devices reaches Add device from the entry', async () => {
    const b = backend();
    dm(b, '/capabilities', json(capsOf([], { owned_fleets: ['fl-a'] })));
    const user = userEvent.setup();
    const { container } = mount(b);
    const entry = await screen.findByRole('link', { name: 'Add device and fleet actions' });
    await user.click(entry);
    expect(container.querySelector('section.split.fleet')).toHaveClass('has-detail');
    expect(within(screen.getByRole('region', { name: 'Fleet detail' })).getByRole('region', { name: 'Add device' })).toBeInTheDocument();
  });

  it('a device page shows the device view and says what is not in this version', async () => {
    const b = backend();
    owner(b);
    mount(b, '/fleet/d/dev-3');
    expect(await screen.findByRole('heading', { level: 2, name: 'dev-3' })).toBeInTheDocument();
    await loaded();
    const fields = within(screen.getByRole('list', { name: 'Device' }));
    expect(fields.getByText('0.4.1 (as the device reported it)')).toBeInTheDocument();
    expect(fields.getByText(/Online when the Backend last knew it; the time is not reported/)).toBeInTheDocument();
    expect(fields.getByText('In progress: transferring (release rel-2, job job-7)')).toBeInTheDocument();
    expect(screen.getByText('This device needs a recovery (a UF2 copy) before it can be updated.')).toBeInTheDocument();
    const unreported = within(screen.getByRole('list', { name: 'Reported by the device' }));
    expect(unreported.getAllByText('not reported')).toHaveLength(5);
    for (const title of ['Log', 'Console', 'Advanced']) {
      const summary = screen.getByText(title, { selector: 'summary' });
      expect(summary.closest('details')).not.toHaveAttribute('open');
    }
    // The reads, from the capabilities the inventory was read with: offered, unsupported, not offered.
    expect(within(screen.getByRole('region', { name: 'Health' })).getByRole('button', { name: 'Read health' })).toBeInTheDocument();
    expect(screen.getByText('This device does not support a log read.')).toBeInTheDocument();
    expect(screen.getByText('A diagnostics read is not offered to you for this device.')).toBeInTheDocument();
    expect(screen.getByText('An audit read is not offered to you for this device.')).toBeInTheDocument();
    expect(await screen.findByText('You have asked no job of this device.')).toBeInTheDocument();
    expect(screen.getByText(/Not offered by this Backend: device management has no console operation/)).toBeInTheDocument();
  });

  it('a device outside the caller\'s fleets is not shown as one of theirs', async () => {
    const b = backend();
    owner(b);
    mount(b, '/fleet/d/dev-x');
    expect(await screen.findByText('Device not in your fleets')).toBeInTheDocument();
    expect(deviceReads(b).map((c) => c.path)).not.toContain(`${DM_BASE}/devices/dev-x`);
  });

  it('a refused device read is shown as a refusal on its page', async () => {
    const b = backend();
    owner(b, OWNER_DEVICES, { ...VIEWS, 'dev-1': undefined as never });
    dm(b, '/devices/dev-1', json({ code: 'not_found', message: 'Gone', request_id: 'req-g', retryable: false }, 404));
    mount(b, '/fleet/d/dev-1');
    expect(await screen.findByText('The Backend refused the device read: Gone')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Device' })).toBeNull();
  });
});

// ------------------------------------------------------------------ the inventory read (draft.5)

const INV = fleetInventory.items as unknown as DmInventoryItem[];
const fleetOf = (fleet_id: string, name: string, device_count: number): DmFleetSummary => ({ fleet_id, name, device_count, owner_count: 1, health_policy: { every_s: 86400 } });
/** An inventory item with nothing reported. */
const bare = (device_id: string, fleet_id: string, over: Partial<DmInventoryItem> = {}): DmInventoryItem =>
  ({ ...INV[1]!, device_id, fleet_id, name: null, last_heard_at: null, battery: null, uptime: null, packets: null, ...over }) as DmInventoryItem;
const page = (items: DmInventoryItem[], next_cursor: string | null = null) => json({ items, next_cursor });
const inventoryPath = (fleet: string, cursor?: string) => `/fleets/${fleet}/devices?${cursor === undefined ? '' : `cursor=${encodeURIComponent(cursor)}&`}limit=200`;
const t = formatBackendTime;
const n = (v: number) => new Intl.NumberFormat().format(v);

/** Two fleets: North (three devices over two pages) and an empty one. */
function served(b: Backend) {
  dm(b, '/fleets', json({ items: [fleetOf('fl-d', 'Empty fleet', 0), fleetOf('fl-a', 'North fleet', 3)] }));
  dm(b, inventoryPath('fl-a'), page([INV[0]!, INV[1]!], 'dev-2'));
  dm(b, inventoryPath('fl-a', 'dev-2'), page([bare('dev-3', 'fl-a', { battery: { percent: null, millivolts: null, reported_at: 5 } })]));
  dm(b, inventoryPath('fl-d'), page([]));
  for (const id of ['dev-1', 'dev-2', 'dev-3']) {
    dm(b, `/capabilities?device_id=${id}`, json(capsOf([devCaps(id, 'fl-a')])));
    dm(b, `/jobs?device_id=${id}`, json({ jobs: [] }));
  }
}

const rowById = (id: string) => table().querySelector(`a[href="/fleet/d/${id}"]`)!.closest('tr')!;
const cellsById = (id: string) => within(rowById(id)).getAllByRole('cell').map((c) => c.textContent);
const tableHrefIds = () => [...table().querySelectorAll('th[scope="row"] a')].map((a) => a.getAttribute('href')!.replace('/fleet/d/', ''));
const inventoryReads = (b: Backend) => dmCalls(b).filter((c) => /\/fleets\/[^/]+\/devices/.test(c.path)).map((c) => c.path.replace(DM_BASE, ''));
const readsDone = () => waitFor(() => expect(screen.queryByText(/^Reading /)).toBeNull());

describe('fleet workspace: the inventory read', () => {
  it('takes the fleets from the list of fleets, an empty one too, and each fleet\'s devices from its pages', async () => {
    const b = backend();
    served(b);
    const user = userEvent.setup();
    mount(b);
    await readsDone();
    // Sorted by the name shown: a reported name, else the id.
    await waitFor(() => expect(tableHrefIds()).toEqual(['dev-2', 'dev-3', 'dev-1']));
    // No capabilities read and no per-device read: the inventory replaces them.
    expect(dmCalls(b).some((c) => c.path.includes('/capabilities'))).toBe(false);
    expect(deviceReads(b)).toEqual([]);
    expect(inventoryReads(b).sort()).toEqual([inventoryPath('fl-a'), inventoryPath('fl-a', 'dev-2'), inventoryPath('fl-d')].sort());
    const select = screen.getByRole('combobox', { name: 'Fleet' });
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['All fleets', 'Empty fleet (0 devices)', 'North fleet (3 devices)']);
    // The name is the reported one, with the id beside it; without one, the id.
    expect(within(rowById('dev-1')).getByRole('rowheader').textContent).toBe('Synthetic node onedev-1');
    expect(within(rowById('dev-2')).getByRole('rowheader').textContent).toBe('dev-2');
    expect(sidebarIds()).toEqual(['dev-2', 'dev-3', 'Synthetic node one']);
    expect(cellsById('dev-1')).toEqual([
      'North fleet', 'Companion', 'Online when last known', '0.3.20', 'None open', 'No',
      t(999900),
      `87%, ${n(4012)} mV (reported ${t(999800)})`,
      `1 d 0 h (reported ${t(999800)})`,
      `140 / 910 / ${n(12034)} (counted ${t(999950)})`,
    ]);
    await user.selectOptions(select, 'fl-d');
    expect(sidebarIds()).toEqual([]);
    expect(screen.getByText('No devices in this fleet')).toBeInTheDocument();
    expect(tableHrefIds()).toEqual([]);
    await user.selectOptions(select, 'fl-a');
    expect(tableHrefIds()).toEqual(['dev-2', 'dev-3', 'dev-1']);
    // Searching finds a reported name.
    await user.selectOptions(select, 'All fleets');
    await user.type(screen.getByRole('searchbox', { name: 'Search' }), 'synthetic node');
    expect(sidebarIds()).toEqual(['Synthetic node one']);
  });

  it('says "not reported" for every null, and never estimates', async () => {
    const b = backend();
    served(b);
    mount(b);
    await readsDone();
    await waitFor(() => expect(tableHrefIds()).toHaveLength(3));
    // dev-3: nothing reported, and a battery report that holds neither a percentage nor a voltage.
    expect(cellsById('dev-3').slice(6)).toEqual(['not reported', 'not reported', 'not reported', 'not reported']);
    for (const c of within(rowById('dev-3')).getAllByRole('cell').slice(6)) expect(c).toHaveClass('not-reported');
    // dev-2: a voltage without a percentage, and no uptime.
    expect(cellsById('dev-2').slice(6)).toEqual([t(998000), `${n(3650)} mV (reported ${t(997000)})`, 'not reported', `0 / 12 / 40 (counted ${t(999950)})`]);
    expect(within(rowById('dev-2')).getAllByRole('cell')[6]).not.toHaveClass('not-reported');
  });

  it('a device page shows what the device reported, with its times', async () => {
    const b = backend();
    served(b);
    mount(b, '/fleet/d/dev-1');
    expect(await screen.findByRole('heading', { level: 2, name: 'dev-1' })).toBeInTheDocument();
    const facts = within(await screen.findByRole('list', { name: 'Reported by the device' }));
    expect(facts.getByText(`Synthetic node one (reported ${t(999000)})`)).toBeInTheDocument();
    expect(facts.getByText(`${t(999900)}; not proof that it is reachable now`)).toBeInTheDocument();
    expect(facts.getByText(`87%, ${n(4012)} mV (reported ${t(999800)})`)).toBeInTheDocument();
    expect(facts.getByText(`1 d 0 h (reported ${t(999800)})`)).toBeInTheDocument();
    expect(facts.getByText(`140 / 910 / ${n(12034)} (counted ${t(999950)})`)).toBeInTheDocument();
    expect(screen.getByText('Companion in fleet North fleet')).toBeInTheDocument();
    expect(screen.getByText('Online when the Backend last knew it')).toBeInTheDocument();
    // The inventory carries no per-device operations: the page reads this device's capabilities, once.
    const health = within(screen.getByRole('region', { name: 'Health' }));
    expect(await health.findByRole('button', { name: 'Read health' })).toBeInTheDocument();
    expect(b.count(`GET ${DM_BASE}/capabilities?device_id=dev-1`)).toBe(1);
  });

  it('a device page says "not reported" for each fact the device never reported', async () => {
    const b = backend();
    served(b);
    mount(b, '/fleet/d/dev-3');
    const facts = within(await screen.findByRole('list', { name: 'Reported by the device' }));
    expect(facts.getAllByText('not reported')).toHaveLength(5);
  });

  it('a Backend without the fleet reads falls back to the capabilities and one read per device', async () => {
    const b = backend();
    owner(b);
    mount(b);
    await loaded();
    expect(tableIds()).toEqual(['dev-1', 'dev-2', 'dev-3']);
    const paths = dmCalls(b).map((c) => c.path.replace(DM_BASE, ''));
    expect(paths[0]).toBe('/fleets');
    expect(paths[1]).toBe('/capabilities');
    expect(deviceReads(b)).toHaveLength(3);
    expect(inventoryReads(b)).toEqual([]);
    expect(cells('dev-1').slice(6)).toEqual(Array(4).fill('not reported'));
  });

  it('a failed list of fleets is an error, not a fall back to the older read', async () => {
    const b = backend();
    dm(b, '/fleets', json({ code: 'unavailable', message: 'Fleets busy', request_id: 'req-f', retryable: true }, 503));
    owner(b);
    mount(b);
    expect(await screen.findByText('Fleets busy')).toBeInTheDocument();
    expect(dmCalls(b).some((c) => c.path.includes('/capabilities'))).toBe(false);
  });

  it('one fleet\'s refusal is that fleet\'s alone; the other fleets render', async () => {
    const b = backend();
    dm(b, '/fleets', json({ items: [fleetOf('fl-a', 'North fleet', 2), fleetOf('fl-x', 'Other fleet', 4), fleetOf('fl-y', 'Gone fleet', 1)] }));
    dm(b, inventoryPath('fl-a'), page([INV[0]!, INV[1]!]));
    dm(b, inventoryPath('fl-x'), json({ code: 'forbidden', message: 'Not an owner', request_id: 'req-x', retryable: false }, 403));
    dm(b, inventoryPath('fl-y'), json({ code: 'not_found', message: 'No such fleet', request_id: 'req-y', retryable: false }, 404));
    mount(b);
    await readsDone();
    await waitFor(() => expect(tableHrefIds()).toEqual(['dev-2', 'dev-1']));
    const notices = within(screen.getByRole('list', { name: 'Fleet reads' }));
    expect(notices.getByText('Other fleet: the Backend refused to list its devices (refused): Not an owner')).toBeInTheDocument();
    expect(notices.getByText('Gone fleet: the Backend refused to list its devices (not found): No such fleet')).toBeInTheDocument();
    expect(sidebarIds()).toEqual(['dev-2', 'Synthetic node one']);
  });

  it('a refused fleet with no other devices is shown as refused, never as "no devices"', async () => {
    const b = backend();
    dm(b, '/fleets', json({ items: [fleetOf('fl-x', 'Other fleet', 4)] }));
    dm(b, inventoryPath('fl-x'), json({ code: 'forbidden', message: 'Not an owner', request_id: 'req-x', retryable: false }, 403));
    mount(b);
    expect(await screen.findByText(/Other fleet: the Backend refused to list its devices/)).toBeInTheDocument();
    expect(screen.queryByText(/No devices in your fleets/)).toBeNull();
  });

  it('an owner of no fleet is told so, from the list of fleets', async () => {
    const b = backend();
    dm(b, '/fleets', json({ items: [] }));
    mount(b, '/fleet', ADMIN);
    expect(await screen.findByText('You own no fleet')).toBeInTheDocument();
    expect(screen.getByText(/As an Instance Admin you have no right over fleet devices/)).toBeInTheDocument();
    expect(inventoryReads(b)).toEqual([]);
  });

  it(`stops a cursor that never ends after ${INVENTORY_PAGE_CAP} pages, and says so`, async () => {
    const b = backend();
    dm(b, '/fleets', json({ items: [fleetOf('fl-a', 'North fleet', 2)] }));
    dm(b, inventoryPath('fl-a'), page([INV[0]!], 'again'));
    // A misbehaving Backend: the same cursor and the same device, page after page.
    dm(b, inventoryPath('fl-a', 'again'), page([INV[0]!, INV[1]!], 'again'));
    mount(b);
    expect(
      await screen.findByText(`North fleet: only the first 2 devices are shown. The Backend offered more than 20 pages of up to 200, and the Reader stopped there.`),
    ).toBeInTheDocument();
    expect(INVENTORY_PAGE_CAP).toBe(20);
    expect(inventoryReads(b)).toHaveLength(20);
    // A device repeated by a page is listed once.
    expect(tableHrefIds()).toEqual(['dev-2', 'dev-1']);
  });

  it('a fleet whose read again fails keeps its devices, marked stale', async () => {
    const b = backend();
    dm(b, '/fleets', json({ items: [fleetOf('fl-a', 'North fleet', 1)] }));
    dm(b, inventoryPath('fl-a'), page([INV[0]!]), json({ code: 'unavailable', message: 'Busy', request_id: 'req-s', retryable: true }, 503));
    const user = userEvent.setup();
    mount(b);
    await waitFor(() => expect(tableHrefIds()).toEqual(['dev-1']));
    await readsDone();
    await user.click(screen.getByRole('button', { name: 'Read again' }));
    expect(await screen.findByText('North fleet: reading it again failed (Busy). Its devices are from the read before.')).toBeInTheDocument();
    expect(cellsById('dev-1')[3]).toBe('0.3.20 (stale)');
    expect(cellsById('dev-1')[6]).toBe(`${t(999900)} (stale)`);
  });

  it('sorts the reported columns by number, with "not reported" last both ways', async () => {
    const b = backend();
    dm(b, '/fleets', json({ items: [fleetOf('fl-a', 'North fleet', 4)] }));
    const r = 100;
    dm(b, inventoryPath('fl-a'), page([
      bare('d-a', 'fl-a', { battery: { percent: 9, millivolts: null, reported_at: r }, uptime: { seconds: 86400, reported_at: r }, packets: { last_24h: 100, last_7d: 1, total: 1, counted_at: r } }),
      bare('d-b', 'fl-a', { battery: { percent: 50, millivolts: 3900, reported_at: r }, uptime: { seconds: 59, reported_at: r }, packets: { last_24h: 9, last_7d: 1, total: 1, counted_at: r } }),
      bare('d-c', 'fl-a', { battery: { percent: null, millivolts: 3700, reported_at: r }, uptime: { seconds: 3600, reported_at: r }, packets: { last_24h: 10, last_7d: 1, total: 1, counted_at: r } }),
      bare('d-d', 'fl-a'),
    ]));
    const user = userEvent.setup();
    mount(b);
    await waitFor(() => expect(tableHrefIds()).toHaveLength(4));
    const sortBy = async (name: string) => user.click(within(table()).getByRole('button', { name }));
    await sortBy('Battery');
    expect(tableHrefIds()).toEqual(['d-a', 'd-b', 'd-c', 'd-d']);
    await sortBy('Battery');
    expect(tableHrefIds()).toEqual(['d-b', 'd-a', 'd-c', 'd-d']);
    await sortBy('Uptime');
    expect(tableHrefIds()).toEqual(['d-b', 'd-c', 'd-a', 'd-d']);
    await sortBy('Uptime');
    expect(tableHrefIds()).toEqual(['d-a', 'd-c', 'd-b', 'd-d']);
    await sortBy('Packets (24 h / 7 d / total)');
    expect(tableHrefIds()).toEqual(['d-b', 'd-c', 'd-a', 'd-d']);
    await sortBy('Packets (24 h / 7 d / total)');
    expect(tableHrefIds()).toEqual(['d-a', 'd-c', 'd-b', 'd-d']);
  });
});
