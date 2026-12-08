import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { createApiClient } from '../api/client';
import { ADMIN_BASE } from '../api/adminApi';
import { DM_BASE, type DmCapabilities, type DmDevice, type DmDeviceCapabilities } from '../api/deviceManagement';
import { AuthContext, type AuthValue } from '../auth/AuthContext';
import { Shell } from '../App';
import device from '../../../contracts/device-management/v1/fixtures/device.json';
import adminCapabilities from '../../../contracts/admin-api/v1/fixtures/capabilities.json';
import federation from '../../../contracts/admin-api/v1/fixtures/status-federation.json';
import nodes from '../../../contracts/admin-api/v1/fixtures/nodes.json';
import { createBackend, json, sessionWith, type Backend } from './backend';

const OWNER = { fleet: 'available', admin: 'unavailable' } as const;
const ADMIN = { fleet: 'unavailable', admin: 'available' } as const;
const BOTH = { fleet: 'available', admin: 'available' } as const;

const ops = [{ operation: 'device.read', allowed: true, availability: 'available' }];
const devCaps = (device_id: string, fleet_id: string): DmDeviceCapabilities =>
  ({ device_id, fleet_id, role: 'companion', principals: ['fleet_owner'], needs_recovery: false, operations: ops }) as DmDeviceCapabilities;
const caps = (devices: DmDeviceCapabilities[], owned: string[]): DmCapabilities =>
  ({ contract: 'mecon-device-management/1.0.0-draft.4', caller: { user_id: 'u-1', is_admin: true, owned_fleets: owned }, features: [], devices }) as DmCapabilities;
const view = (device_id: string, fleet_id: string): DmDevice => ({ ...(device as unknown as DmDevice), device_id, fleet_id }) as DmDevice;

const brokers = {
  brokers: [
    { id: 'node-3', label: 'Broker primary', role: 'primary', connectivity: 'connected', health: 'ok', last_report_at: 999990, devices: { online: 7, unknown: 2, offline: 1 } },
    { id: 'node-4', label: 'Broker secondary', role: 'secondary', connectivity: 'unreachable', health: 'down', last_report_at: 900000, devices: { online: 0, unknown: 10, offline: 0 } },
  ],
};
const proxies = {
  proxies: [{ id: 'node-6', label: 'Proxy one', connectivity: 'connected', health: 'ok', last_report_at: 999500, tunnel: 'registered', routes: 12 }],
};
const forbidden = { code: 'forbidden', message: 'not an Instance Admin', request_id: 'req-77', retryable: false };
const adm = (b: Backend, path: string, ...r: Array<() => Response>) => b.on(`GET ${ADMIN_BASE}${path}`, ...r);
const adminCalls = (b: Backend) => b.calls.filter((c) => c.path.startsWith(ADMIN_BASE));
const noBody404 = () => new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain' } });

/** A Backend that serves the Admin API: the inventory, one node each, the three status reads and the capabilities. */
function serving(b: Backend) {
  adm(b, '/nodes', json(nodes));
  for (const n of nodes.nodes) adm(b, `/nodes/${n.id}`, json(n));
  adm(b, '/status/federation', json(federation));
  adm(b, '/status/brokers', json(brokers));
  adm(b, '/status/proxy', json(proxies));
  adm(b, '/capabilities', json(adminCapabilities));
}

/** Device Management: two devices of one fleet, on an older Backend (no fleet reads). */
function devices(b: Backend) {
  b.on(`GET ${DM_BASE}/fleets`, noBody404);
  b.on(`GET ${DM_BASE}/capabilities`, json(caps([devCaps('dev-1', 'fl-a'), devCaps('dev-2', 'fl-a')], ['fl-a'])));
  for (const id of ['dev-1', 'dev-2']) {
    b.on(`GET ${DM_BASE}/devices/${id}`, json(view(id, 'fl-a')));
    b.on(`GET ${DM_BASE}/jobs?device_id=${id}`, json({ jobs: [] }));
  }
}

function mount(b: Backend, path: string, roles: Record<string, string>, fetchImpl: unknown = b.fetchMock) {
  const session = sessionWith(roles as never);
  const api = createApiClient({ fetchImpl: fetchImpl as typeof fetch, initialCapabilities: session.capabilities });
  const value = { status: 'signedIn', session, devices: { status: 'idle' }, api, refreshSession: async () => null, loadDevices: async () => {} } as unknown as AuthValue;
  vi.stubGlobal('fetch', fetchImpl);
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AuthContext.Provider value={value}>
        <Shell />
      </AuthContext.Provider>
    </MemoryRouter>,
  );
}

const group = () => screen.getByRole('navigation', { name: 'Infrastructure' });
const nodeLinks = () => within(within(group()).getByRole('list', { name: 'Nodes' })).getAllByRole('link');
const settled = () => waitFor(() => expect(screen.queryAllByText('Loading…')).toHaveLength(0));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('infrastructure: who sees it', () => {
  it('an Instance Admin sees an Infrastructure group, apart from the devices, with each node\'s kind and health', async () => {
    const b = createBackend();
    devices(b);
    serving(b);
    mount(b, '/fleet', BOTH);
    await waitFor(() => expect(nodeLinks()).toHaveLength(7));
    const first = nodeLinks()[0]!;
    expect(first).toHaveTextContent('Backend one');
    expect(first).toHaveTextContent('Backend instance');
    expect(first).toHaveAttribute('href', '/fleet/infra/node-1');
    // Told apart: ok, stale, down and unknown are four different texts, and none says "connected" without "when last observed".
    const meta = nodeLinks().map((l) => l.textContent ?? '');
    expect(meta.find((t) => t.includes('Broker secondary'))).toContain('Down');
    expect(meta.find((t) => t.includes('Connector one'))).toContain('Stale: its last report is old');
    expect(meta.find((t) => t.includes('Connector two'))).toContain('Unknown: nothing has been reported');
    expect(meta.find((t) => t.includes('Connector two'))).toContain('Connectivity unknown');
    expect(meta.find((t) => t.includes('Backend one'))).toContain('Connected when last observed');
    // The group reads the inventory only; the status reads wait for an infrastructure route.
    expect(adminCalls(b).map((c) => c.path.replace(ADMIN_BASE, ''))).toEqual(['/nodes']);
  });

  it('a Fleet Owner who is not an Instance Admin sees no Infrastructure group and makes no admin request', async () => {
    const b = createBackend();
    devices(b);
    mount(b, '/fleet', OWNER);
    await screen.findByRole('region', { name: 'Devices' });
    expect(screen.queryByRole('navigation', { name: 'Infrastructure' })).toBeNull();
    expect(screen.queryByText('Infrastructure')).toBeNull();
    expect(adminCalls(b)).toEqual([]);
  });

  it.each(['/fleet/infra', '/fleet/infra/node-1'])('a direct link to %s without the admin capability is refused, not redirected, and sends no admin request', async (path) => {
    const b = createBackend();
    devices(b);
    serving(b);
    mount(b, path, OWNER);
    expect(await screen.findByText('Infrastructure is not available to your account')).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Infrastructure' })).toBeNull();
    await settled();
    expect(adminCalls(b)).toEqual([]);
  });

  it('an Instance Admin who owns no fleet still gets the group, and the empty devices say where the infrastructure is', async () => {
    const b = createBackend();
    b.on(`GET ${DM_BASE}/fleets`, noBody404);
    b.on(`GET ${DM_BASE}/capabilities`, json(caps([], [])));
    serving(b);
    mount(b, '/fleet', ADMIN);
    await waitFor(() => expect(nodeLinks()).toHaveLength(7));
    expect(screen.getByText('You own no fleet')).toBeInTheDocument();
  });
});

describe('infrastructure: never mixed with the device fleet', () => {
  it('a node is not in the device list, the overview table, the device count or the fleet actions, and no device read is made for it', async () => {
    const b = createBackend();
    devices(b);
    serving(b);
    mount(b, '/fleet', BOTH);
    await waitFor(() => expect(nodeLinks()).toHaveLength(7));
    const list = within(screen.getByRole('region', { name: 'Devices' }));
    expect(list.getAllByRole('link').map((l) => l.querySelector('.conv-title')!.textContent)).toEqual(['dev-1', 'dev-2']);
    const table = screen.getByRole('table');
    expect(within(table).getAllByRole('rowheader').map((h) => h.textContent)).toEqual(['dev-1', 'dev-2']);
    expect(within(table).queryByText(/node-/)).toBeNull();
    // Bulk actions are of the devices of the fleet: the preview and the confirmation name devices, never a node.
    const actions = (await screen.findByRole('heading', { name: 'Fleet actions' })).closest('section')!;
    expect(actions.textContent).not.toMatch(/node-\d/);
    expect(actions.textContent).toMatch(/dev-1|dev-2|devices/i);
    expect(document.querySelector('.fleet-overview')!.textContent).not.toMatch(/node-\d/);
    expect(b.calls.filter((c) => /\/devices\/node-|\/jobs\?device_id=node-|\/fleets\/node-/.test(c.path))).toEqual([]);
    // And no admin write at all.
    expect(b.calls.filter((c) => c.path.startsWith(ADMIN_BASE) && c.method !== 'GET')).toEqual([]);
  });

  it('nodes are not offered a device bulk action: the infrastructure pages have no control that acts on them', async () => {
    const b = createBackend();
    devices(b);
    serving(b);
    mount(b, '/fleet/infra/node-3', BOTH);
    await screen.findByRole('heading', { name: 'Broker primary' });
    const section = screen.getByRole('heading', { name: 'Actions' }).closest('section')!;
    expect(within(section).queryAllByRole('button')).toEqual([]);
    expect(screen.queryByRole('button', { name: /Upgrade All|Health Ping|Confirm|Apply|Drain|Restart|Remove|Rotate/ })).toBeNull();
  });
});

describe('infrastructure: the node page', () => {
  it('shows a broker as the Backend reports it, with its broker status, and the credential as set or unset, never a value', async () => {
    const b = createBackend();
    devices(b);
    serving(b);
    mount(b, '/fleet/infra/node-3', BOTH);
    await screen.findByRole('heading', { name: 'Broker primary' });
    const node = within(screen.getByRole('list', { name: 'Node' }));
    expect(node.getByText('Health').parentElement).toHaveTextContent('OK as last reported');
    expect(node.getByText('Version').parentElement).toHaveTextContent('2.0.0');
    expect(node.getByText('Transport credential').parentElement).toHaveTextContent(/^Transport credential Set; last rotated /);
    expect(node.getByText('Administrative state').parentElement).toHaveTextContent('In service');
    expect(node.getByText('Last report').parentElement).toHaveTextContent("the Backend's last observation, not live");
    // A field the contract does not report for this node is "not reported", never filled in.
    expect(node.getByText('Last action').parentElement).toHaveTextContent('not reported');
    const status = await screen.findByRole('list', { name: 'Broker node-3' });
    expect(within(status).getByText('Devices online, as the broker last saw them').parentElement).toHaveTextContent('7');
    expect(within(status).getByText('Devices unknown').parentElement).toHaveTextContent('2');
    expect(within(status).getByText('Devices offline').parentElement).toHaveTextContent('1');
  });

  it('says "not reported" for a node that never reported, and for a credential or last action the contract left out', async () => {
    const b = createBackend();
    devices(b);
    serving(b);
    mount(b, '/fleet/infra/node-7', BOTH);
    await screen.findByRole('heading', { name: 'Connector two' });
    const node = within(screen.getByRole('list', { name: 'Node' }));
    expect(node.getByText('Last report').parentElement).toHaveTextContent('not reported');
    expect(node.getByText('Last report').parentElement).not.toHaveTextContent('1970');
    expect(node.getByText('Health').parentElement).toHaveTextContent('Unknown: nothing has been reported');
    expect(node.getByText('Transport credential').parentElement).toHaveTextContent('Not set');
  });

  it('says "not reported" for the credential of a node the contract gives none, and for a broker missing from the broker status', async () => {
    const b = createBackend();
    devices(b);
    serving(b);
    adm(b, '/status/brokers', json({ brokers: [brokers.brokers[1]] }));
    mount(b, '/fleet/infra/node-1', BOTH);
    await screen.findByRole('heading', { name: 'Backend one' });
    expect(within(screen.getByRole('list', { name: 'Node' })).getByText('Transport credential').parentElement).toHaveTextContent('not reported');
    expect(screen.queryByRole('heading', { name: 'Broker status' })).toBeNull();
    // The same broker page of a broker the status read omits.
    const b2 = createBackend();
    devices(b2);
    serving(b2);
    adm(b2, '/status/brokers', json({ brokers: [brokers.brokers[1]] }));
    document.body.innerHTML = '';
    mount(b2, '/fleet/infra/node-3', BOTH);
    expect(await screen.findByText('This broker is not reported in the broker status.')).toBeInTheDocument();
  });

  it('lists the Backend\'s node actions as "not offered here yet", with no control', async () => {
    const b = createBackend();
    devices(b);
    serving(b);
    mount(b, '/fleet/infra/node-3', BOTH);
    const list = await screen.findByRole('list', { name: 'Actions not offered here yet' });
    const names = within(list).getAllByRole('listitem').map((li) => li.textContent);
    expect(names.some((t) => t!.startsWith('node.restart') && t!.includes('Needs a preview and a confirmation'))).toBe(true);
    expect(names.some((t) => t!.startsWith('node.drain') && !t!.includes('Needs a preview'))).toBe(true);
    expect(names.every((t) => t!.includes('not offered here yet') || t!.includes('Not offered here yet'))).toBe(true);
    expect(within(list).queryAllByRole('button')).toEqual([]);
    expect(b.calls.filter((c) => c.method !== 'GET')).toEqual([]);
  });

  it('a node the Backend does not have is a refusal with its code and request id, not "not served"', async () => {
    const b = createBackend();
    devices(b);
    serving(b);
    adm(b, '/nodes/node-9', json({ code: 'not_found', message: 'no such node', request_id: 'req-12', retryable: false }, 404));
    mount(b, '/fleet/infra/node-9', BOTH);
    expect(await screen.findByText(/no such node/)).toBeInTheDocument();
    expect(screen.getByText(/not_found/)).toBeInTheDocument();
    expect(screen.getByText('Request ID: req-12')).toBeInTheDocument();
    expect(screen.queryByText('Not served')).toBeNull();
  });

  it('offers Back to the fleet (the drill-down on a phone)', async () => {
    const b = createBackend();
    devices(b);
    serving(b);
    mount(b, '/fleet/infra/node-3', BOTH);
    await screen.findByRole('heading', { name: 'Broker primary' });
    const split = document.querySelector('section.split')!;
    expect(split).toHaveClass('has-detail');
    expect(screen.getByRole('link', { name: 'Back to fleet' })).toHaveAttribute('href', '/fleet');
  });
});

describe('infrastructure: the status overview', () => {
  it('shows federation, brokers and the Proxy as reported, with an isolated peer and a peer with no convergence time told apart', async () => {
    const b = createBackend();
    devices(b);
    serving(b);
    adm(
      b,
      '/status/federation',
      json({ ...federation, peers: [...federation.peers, { ...federation.peers[1], instance_id: 'peer-d', last_converged_at: null, owner_action: 'export_by_hand', local_data: 'kept', state: 'retired', accepts_ingestion: false }] }),
    );
    mount(b, '/fleet/infra', BOTH);
    const fed = await screen.findByRole('heading', { name: 'Federation' });
    const section = fed.closest('section')!;
    await within(section).findByRole('list', { name: 'Peer peer-c' });
    expect(within(within(section).getByRole('list', { name: 'Peer peer-c' })).getByText('Isolated').parentElement).toHaveTextContent('Yes (more than 3600 s)');
    expect(within(within(section).getByRole('list', { name: 'Peer peer-b' })).getByText('Isolated').parentElement).toHaveTextContent('No');
    const d = within(within(section).getByRole('list', { name: 'Peer peer-d' }));
    expect(d.getByText('Last converged').parentElement).toHaveTextContent('not reported');
    expect(d.getByText('Owner action').parentElement).toHaveTextContent('Export by hand');
    expect(d.getByText('Data held locally').parentElement).toHaveTextContent('kept');
    expect(within(within(section).getByRole('list', { name: 'Peer peer-a' })).getByText('Peer').parentElement).toHaveTextContent('(this Backend)');
    const brk = (await screen.findByRole('heading', { name: 'Brokers' })).closest('section')!;
    expect(await within(brk).findByRole('list', { name: 'Broker node-4' })).toHaveTextContent('Down');
    const prx = (await screen.findByRole('heading', { name: 'Proxy' })).closest('section')!;
    const p = await within(prx).findByRole('list', { name: 'Proxy node-6' });
    expect(p).toHaveTextContent('Registered');
    expect(p).toHaveTextContent('12');
  });

  it('shows no estimate of the current state: every time says it is the last observation', async () => {
    const b = createBackend();
    devices(b);
    serving(b);
    mount(b, '/fleet/infra', BOTH);
    await screen.findByRole('list', { name: 'Broker node-3' });
    expect(screen.getByText(/not a live view/)).toBeInTheDocument();
    expect(within(screen.getByRole('list', { name: 'Broker node-3' })).getByText('Last report').parentElement).toHaveTextContent("last observation, not live");
  });
});

describe('infrastructure: not served, refused and failed are told apart', () => {
  it('a Backend without the Admin API is "not served", never an empty inventory', async () => {
    const b = createBackend();
    devices(b);
    adm(b, '/nodes', noBody404);
    mount(b, '/fleet', BOTH);
    expect(await within(await screen.findByRole('navigation', { name: 'Infrastructure' })).findByText('Not served')).toBeInTheDocument();
    expect(screen.queryByText('No nodes listed')).toBeNull();
  });

  it('an empty inventory is "no nodes listed", not "not served"', async () => {
    const b = createBackend();
    devices(b);
    adm(b, '/nodes', json({ nodes: [] }));
    mount(b, '/fleet', BOTH);
    expect(await screen.findByText('No nodes listed')).toBeInTheDocument();
    expect(screen.queryByText('Not served')).toBeNull();
  });

  it('a refusal shows its title, code, message and request id, and not the earlier list', async () => {
    const b = createBackend();
    devices(b);
    adm(b, '/nodes', json(forbidden, 403));
    mount(b, '/fleet', BOTH);
    const nav = await screen.findByRole('navigation', { name: 'Infrastructure' });
    expect(await within(nav).findByText('Refused')).toBeInTheDocument();
    expect(within(nav).getByText(/forbidden/)).toBeInTheDocument();
    expect(within(nav).getByText(/not an Instance Admin/)).toBeInTheDocument();
    expect(within(nav).getByText('Request ID: req-77')).toBeInTheDocument();
    expect(within(nav).queryByRole('list', { name: 'Nodes' })).toBeNull();
  });

  it('a failure shows its title, code, message and request id, with a way to try again', async () => {
    const b = createBackend();
    devices(b);
    adm(b, '/nodes', json({ code: 'unavailable', message: 'audit is down', request_id: 'req-90', retryable: true }, 503), json(nodes));
    const user = userEvent.setup();
    mount(b, '/fleet', BOTH);
    const nav = await screen.findByRole('navigation', { name: 'Infrastructure' });
    expect(await within(nav).findByText('Could not read the nodes')).toBeInTheDocument();
    expect(within(nav).getByText(/unavailable: audit is down/)).toBeInTheDocument();
    expect(within(nav).getByText('Request ID: req-90')).toBeInTheDocument();
    await user.click(within(nav).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(nodeLinks()).toHaveLength(7));
  });

  it('a read that fails after one that worked keeps the list and says it is from the read before', async () => {
    const b = createBackend();
    devices(b);
    adm(b, '/nodes', json(nodes), json({ code: 'unavailable', message: 'busy', request_id: 'req-91', retryable: true }, 503));
    const user = userEvent.setup();
    mount(b, '/fleet', BOTH);
    await waitFor(() => expect(nodeLinks()).toHaveLength(7));
    await user.click(screen.getByRole('button', { name: 'Read infrastructure again' }));
    expect(await within(group()).findByText(/Reading it again failed \(busy\)/)).toBeInTheDocument();
    expect(nodeLinks()).toHaveLength(7);
  });

  it('a refusal on a later read drops the nodes read before, and shows the refusal', async () => {
    const b = createBackend();
    devices(b);
    adm(b, '/nodes', json(nodes), json(forbidden, 403));
    const user = userEvent.setup();
    mount(b, '/fleet', BOTH);
    await waitFor(() => expect(nodeLinks()).toHaveLength(7));
    await user.click(screen.getByRole('button', { name: 'Read infrastructure again' }));
    expect(await within(group()).findByText('Refused')).toBeInTheDocument();
    expect(within(group()).queryByRole('list', { name: 'Nodes' })).toBeNull();
    expect(within(group()).getByText('Request ID: req-77')).toBeInTheDocument();
  });

  it('each status read has its own state: one refused, one not served, one served', async () => {
    const b = createBackend();
    devices(b);
    serving(b);
    adm(b, '/status/federation', json(forbidden, 403));
    adm(b, '/status/brokers', noBody404);
    mount(b, '/fleet/infra', BOTH);
    const fed = (await screen.findByRole('heading', { name: 'Federation' })).closest('section')!;
    expect(await within(fed).findByText('Refused')).toBeInTheDocument();
    expect(within(fed).getByText('Request ID: req-77')).toBeInTheDocument();
    const brk = screen.getByRole('heading', { name: 'Brokers' }).closest('section')!;
    expect(await within(brk).findByText('Not served')).toBeInTheDocument();
    const prx = screen.getByRole('heading', { name: 'Proxy' }).closest('section')!;
    expect(await within(prx).findByRole('list', { name: 'Proxy node-6' })).toBeInTheDocument();
  });
});

describe('infrastructure: bounded reads that stop with the page', () => {
  it('reads the three status reads at most 2 at a time, and never polls', async () => {
    const b = createBackend();
    devices(b);
    serving(b);
    let inflight = 0;
    let max = 0;
    const gates: Array<() => void> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (!url.startsWith(`${ADMIN_BASE}/status/`)) return b.fetchMock(input, init);
      inflight++;
      max = Math.max(max, inflight);
      await new Promise<void>((r) => gates.push(r));
      inflight--;
      return b.fetchMock(input, init);
    });
    mount(b, '/fleet/infra', BOTH, fetchImpl);
    await waitFor(() => expect(gates).toHaveLength(2));
    expect(max).toBe(2);
    await act(async () => gates.shift()!());
    await waitFor(() => expect(gates.length).toBe(2));
    while (gates.length) await act(async () => gates.shift()!());
    await screen.findByRole('list', { name: 'Proxy node-6' });
    expect(max).toBe(2);
    const before = adminCalls(b).length;
    await new Promise((r) => setTimeout(r, 300));
    expect(adminCalls(b)).toHaveLength(before);
    expect(b.count(`GET ${ADMIN_BASE}/status/proxy`)).toBe(1);
  });

  it('a page that is gone starts no read it had not started', async () => {
    const b = createBackend();
    devices(b);
    serving(b);
    const gates: Array<() => void> = [];
    const started: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith(`${ADMIN_BASE}/status/`)) {
        started.push(String(input));
        await new Promise<void>((r) => gates.push(r));
      }
      return b.fetchMock(input, init);
    });
    const view = mount(b, '/fleet/infra', BOTH, fetchImpl);
    await waitFor(() => expect(gates).toHaveLength(2));
    expect(started).toHaveLength(2);
    view.unmount();
    await act(async () => gates.splice(0).forEach((g) => g()));
    await new Promise((r) => setTimeout(r, 50));
    expect(started).toHaveLength(2);
    expect(b.count(`GET ${ADMIN_BASE}/status/proxy`)).toBe(0);
  });
});
