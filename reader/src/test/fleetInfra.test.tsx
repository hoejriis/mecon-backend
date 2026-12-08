import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { createApiClient } from '../api/client';
import { ADMIN_BASE } from '../api/adminApi';
import { ACTION_POLL_LIMIT_MS, ACTION_POLL_MS } from '../fleet/nodeActionRules';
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

  it('the node page has no device bulk action: its controls act on this node alone', async () => {
    const b = createBackend();
    devices(b);
    serving(b);
    mount(b, '/fleet/infra/node-3', BOTH);
    await screen.findByRole('heading', { name: 'Broker primary' });
    const section = screen.getByRole('heading', { name: 'Actions' }).closest('section')!;
    await within(section).findByRole('list', { name: 'Node actions' });
    expect(screen.queryByRole('button', { name: /Upgrade All|Health Ping/ })).toBeNull();
    // Every control names this node and none is sent anywhere before it is confirmed.
    for (const btn of within(section).getAllByRole('button')) expect(btn).toHaveAccessibleName(/Broker primary/);
    expect(b.calls.filter((c) => c.method !== 'GET')).toEqual([]);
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

  it('a Backend instance shows the federation peer that names it, and only that one', async () => {
    const b = createBackend();
    devices(b);
    serving(b);
    mount(b, '/fleet/infra/node-2', BOTH);
    await screen.findByRole('heading', { name: 'Backend two' });
    const fed = await screen.findByRole('heading', { name: 'Federation' });
    const section = within(fed.closest('section')!);
    const peerB = federation.peers.find((p) => p.node_id === 'node-2')!;
    expect(section.getByRole('list', { name: `Peer ${peerB.instance_id}` })).toBeInTheDocument();
    for (const p of federation.peers.filter((q) => q.node_id !== 'node-2')) expect(section.queryByRole('list', { name: `Peer ${p.instance_id}` })).toBeNull();
  });

  it('a Backend instance no peer names says so, and a broker shows no federation section', async () => {
    const b = createBackend();
    devices(b);
    serving(b);
    adm(b, '/status/federation', json({ ...federation, peers: federation.peers.map((p) => ({ ...p, node_id: null })) }));
    mount(b, '/fleet/infra/node-1', BOTH);
    await screen.findByRole('heading', { name: 'Backend one' });
    expect(await screen.findByText(/No peer of the federation status names this node\./)).toBeInTheDocument();
    const b2 = createBackend();
    devices(b2);
    serving(b2);
    document.body.innerHTML = '';
    mount(b2, '/fleet/infra/node-3', BOTH);
    await screen.findByRole('heading', { name: 'Broker primary' });
    expect(screen.queryByRole('heading', { name: 'Federation' })).toBeNull();
  });

  it('says a Backend instance has no transport credential to show, and "not reported" for a broker missing from the broker status', async () => {
    const b = createBackend();
    devices(b);
    serving(b);
    adm(b, '/status/brokers', json({ brokers: [brokers.brokers[1]] }));
    mount(b, '/fleet/infra/node-1', BOTH);
    await screen.findByRole('heading', { name: 'Backend one' });
    expect(within(screen.getByRole('list', { name: 'Node' })).getByText('Transport credential').parentElement).toHaveTextContent('Not applicable to a Backend instance');
    expect(screen.queryByRole('heading', { name: 'Broker status' })).toBeNull();
    // A Connector the Backend gives no credential field: not reported, never "not set".
    const bc = createBackend();
    devices(bc);
    serving(bc);
    const { credential: _gone, ...node5 } = nodes.nodes.find((n) => n.id === 'node-5')! as Record<string, unknown> & { credential?: unknown };
    void _gone;
    adm(bc, '/nodes/node-5', json(node5));
    document.body.innerHTML = '';
    mount(bc, '/fleet/infra/node-5', BOTH);
    await screen.findByRole('heading', { name: 'Connector one' });
    expect(within(screen.getByRole('list', { name: 'Node' })).getByText('Transport credential').parentElement).toHaveTextContent('not reported');
    // The same broker page of a broker the status read omits.
    const b2 = createBackend();
    devices(b2);
    serving(b2);
    adm(b2, '/status/brokers', json({ brokers: [brokers.brokers[1]] }));
    document.body.innerHTML = '';
    mount(b2, '/fleet/infra/node-3', BOTH);
    expect(await screen.findByText('This broker is not reported in the broker status.')).toBeInTheDocument();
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

describe('infrastructure: node actions', () => {
  const PREVIEW = {
    preview_id: 'prv-1',
    action: 'node.restart',
    target_id: 'node-3',
    admin_rev: 0,
    expires_at: 1000300,
    confirm_token: `ct_${'a'.repeat(32)}`,
    effects: { interrupts: true },
  };
  const RESULT = { action: 'node.restart', action_id: 'act-4', target_id: 'node-3', result: 'requested', audit_id: 'aud-4', admin_rev: 1, replayed: false };
  const DRAINED = { action: 'node.drain', action_id: 'act-3', target_id: 'node-3', result: 'applied', audit_id: 'aud-3', admin_rev: 1, replayed: false };
  const apiError = (code: string, status: number, request_id = 'req-31', message = `${code} message`) => json({ code, message, request_id, retryable: false }, status);
  const node3 = nodes.nodes.find((n) => n.id === 'node-3')!;
  const withAction = (last_action: unknown) => ({ ...node3, last_action });

  const settle = async (ms = 0) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  };
  const press = async (name: string | RegExp) => {
    fireEvent.click(screen.getByRole('button', { name }));
    await settle();
  };
  const posts = (b: Backend, path: string) => b.callsTo(`POST ${ADMIN_BASE}${path}`);
  const nodeGets = (b: Backend) => b.callsTo(`GET ${ADMIN_BASE}/nodes/node-3`).length;
  const deviceCalls = (b: Backend) => b.calls.filter((c) => c.path.startsWith(DM_BASE)).length;
  const actionSection = () => screen.getByRole('heading', { name: 'Actions' }).closest('section')!;

  async function open(b: Backend, id = 'node-3', node?: unknown) {
    devices(b);
    serving(b);
    if (node) adm(b, `/nodes/${id}`, json(node));
    mount(b, `/fleet/infra/${id}`, BOTH);
    await settle();
    await settle();
    within(actionSection()).getByRole('list', { name: 'Node actions' });
  }

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('offers an action only where the Backend lists it for the caller and the contract says it applies, and says why not for the rest', async () => {
    const b = createBackend();
    await open(b);
    const list = within(screen.getByRole('list', { name: 'Node actions' }));
    // A broker in service: drain, restart, rotate and remove; resume needs a draining node.
    for (const n of [/^Drain Broker primary/, /^Preview Restart Broker primary/, /^Preview Rotate credential Broker primary/, /^Preview Remove Broker primary/]) {
      expect(list.getByRole('button', { name: n })).toBeEnabled();
    }
    expect(list.queryByRole('button', { name: /Resume/ })).toBeNull();
    expect(list.getByText('Not offered: Needs a draining node; this one is in service.')).toBeInTheDocument();
    expect(list.getAllByRole('button')).toHaveLength(4);
    expect(b.calls.filter((c) => c.method !== 'GET')).toEqual([]);
  });

  it('a Backend instance is never offered a rotation or a removal, though the Backend lists both', async () => {
    const b = createBackend();
    await open(b, 'node-1');
    const list = within(screen.getByRole('list', { name: 'Node actions' }));
    expect(list.queryByRole('button', { name: /Rotate|Remove/ })).toBeNull();
    expect(list.getAllByText('Not offered: Does not apply to a Backend instance.')).toHaveLength(2);
    // Drain and restart are offered; the Connector below is offered neither a drain nor a resume.
    expect(list.getByRole('button', { name: /^Drain Backend one/ })).toBeInTheDocument();
    expect(list.getByRole('button', { name: /^Preview Restart Backend one/ })).toBeInTheDocument();
  });

  it('a Connector is not offered a drain or a resume', async () => {
    const b = createBackend();
    await open(b, 'node-5');
    const list = within(screen.getByRole('list', { name: 'Node actions' }));
    expect(list.queryByRole('button', { name: /Drain|Resume/ })).toBeNull();
    expect(list.getAllByText('Not offered: Does not apply to a Connector.')).toHaveLength(2);
    expect(list.getByRole('button', { name: /^Preview Rotate credential Connector one/ })).toBeInTheDocument();
  });

  it('an action the Backend does not list for the caller is not offered, with the reason', async () => {
    const b = createBackend();
    devices(b);
    serving(b);
    adm(b, '/capabilities', json({ ...adminCapabilities, actions: adminCapabilities.actions.filter((a) => a.action !== 'node.restart') }));
    mount(b, '/fleet/infra/node-3', BOTH);
    await settle();
    await settle();
    const list = within(screen.getByRole('list', { name: 'Node actions' }));
    expect(list.queryByRole('button', { name: /Restart/ })).toBeNull();
    expect(list.getByText('Not offered: The Backend does not list it for you.')).toBeInTheDocument();
  });

  it('an action whose node kinds the Backend does not name is not offered, and is offered only for the kinds it names', async () => {
    const b = createBackend();
    devices(b);
    serving(b);
    const actions = adminCapabilities.actions.map((a) =>
      a.action === 'node.restart' ? { action: a.action, target: a.target, destructive: a.destructive } : a.action === 'node.drain' ? { ...a, node_kinds: ['backend'] } : a,
    );
    adm(b, '/capabilities', json({ ...adminCapabilities, actions }));
    mount(b, '/fleet/infra/node-3', BOTH);
    await settle();
    await settle();
    const list = within(screen.getByRole('list', { name: 'Node actions' }));
    expect(list.queryByRole('button', { name: /Restart/ })).toBeNull();
    expect(list.getByText('Not offered: The Backend does not say which kinds of node it applies to.')).toBeInTheDocument();
    // The Backend names only Backend instances for a drain: a broker is not offered one, whatever the README's table says.
    expect(list.queryByRole('button', { name: /^Drain/ })).toBeNull();
    expect(list.getAllByText('Not offered: Does not apply to a broker.').length).toBeGreaterThanOrEqual(1);
  });

  it('an answer the Backend marks as a replay is told as the answer to the request sent before', async () => {
    const b = createBackend();
    await open(b);
    b.on(`POST ${ADMIN_BASE}/actions`, json({ ...DRAINED, replayed: true }));
    await press(/^Drain Broker primary/);
    await press('Confirm drain of Broker primary');
    expect(screen.getByText(/This is the Backend.s answer to the request sent before; it was done once\./)).toBeInTheDocument();
  });

  it('a first answer is not told as a replay', async () => {
    const b = createBackend();
    await open(b);
    b.on(`POST ${ADMIN_BASE}/actions`, json(DRAINED));
    await press(/^Drain Broker primary/);
    await press('Confirm drain of Broker primary');
    expect(screen.queryByText(/answer to the request sent before/)).toBeNull();
  });

  it('a draining node is offered a resume and not a drain', async () => {
    const b = createBackend();
    devices(b);
    serving(b);
    adm(b, '/nodes/node-3', json({ ...node3, admin_state: 'draining' }));
    mount(b, '/fleet/infra/node-3', BOTH);
    await settle();
    await settle();
    const list = within(screen.getByRole('list', { name: 'Node actions' }));
    expect(list.getByRole('button', { name: /^Resume Broker primary/ })).toBeInTheDocument();
    expect(list.queryByRole('button', { name: /^Drain/ })).toBeNull();
  });

  it('a direct action is one confirmation naming the action and the node, then one request under one key, and a double press sends one', async () => {
    const b = createBackend();
    await open(b);
    b.on(`POST ${ADMIN_BASE}/actions`, json(DRAINED));
    await press(/^Drain Broker primary/);
    // Nothing is sent by choosing the action.
    expect(posts(b, '/actions')).toHaveLength(0);
    const confirm = within(screen.getByRole('group', { name: 'Confirm Drain' }));
    expect(confirm.getByText('Drain Broker primary (node-3)? It is done once.')).toBeInTheDocument();
    const go = confirm.getByRole('button', { name: 'Confirm drain of Broker primary' });
    // Both presses land before the page can re-render: one request.
    act(() => {
      fireEvent.click(go);
      fireEvent.click(go);
    });
    await settle();
    const sent = posts(b, '/actions');
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!.body!)).toEqual({ action: 'node.drain', target_id: 'node-3' });
    expect(sent[0]!.headers.get('Idempotency-Key')).toMatch(/^adm-[0-9a-f-]{36}$/);
    // A destructive-only route was not touched, and the answer is told as the Backend gave it.
    expect(posts(b, '/actions/previews')).toHaveLength(0);
    expect(screen.getByText(/Applied: the Backend answered that node\.drain was applied to node-3 \(audit entry aud-3/)).toBeInTheDocument();
  });

  it('a destructive action is a preview that writes nothing, its details, an explicit confirmation, then one apply with the token under one key', async () => {
    const b = createBackend();
    await open(b);
    b.on(`POST ${ADMIN_BASE}/actions/previews`, json(PREVIEW));
    b.on(`POST ${ADMIN_BASE}/actions/previews/prv-1/apply`, json(RESULT));
    await press(/^Preview Restart Broker primary/);
    expect(posts(b, '/actions/previews')).toHaveLength(1);
    expect(JSON.parse(posts(b, '/actions/previews')[0]!.body!)).toEqual({ action: 'node.restart', target_id: 'node-3' });
    expect(posts(b, '/actions/previews')[0]!.headers.get('Idempotency-Key')).toBeNull();
    // It was never sent as a direct action, and the preview alone applies nothing, however long the page waits.
    expect(posts(b, '/actions')).toHaveLength(0);
    await settle(ACTION_POLL_MS * 5);
    expect(posts(b, '/actions/previews/prv-1/apply')).toHaveLength(0);
    expect(screen.getByText('It interrupts the node: what it serves is interrupted.')).toBeInTheDocument();
    const go = within(screen.getByRole('group', { name: 'Confirm Restart' })).getByRole('button', { name: 'Confirm restart of Broker primary' });
    // Both presses land before the page can re-render: one request.
    act(() => {
      fireEvent.click(go);
      fireEvent.click(go);
    });
    await settle();
    const sent = posts(b, '/actions/previews/prv-1/apply');
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!.body!)).toEqual({ confirm_token: PREVIEW.confirm_token });
    expect(sent[0]!.headers.get('Idempotency-Key')).toMatch(/^adm-/);
    expect(posts(b, '/actions')).toHaveLength(0);
  });

  it('a requested restart is not shown as done until the node reports it; it is followed for a bounded time', async () => {
    const b = createBackend();
    // The node shows an earlier restart that succeeded.
    await open(b, 'node-3', withAction({ action: 'node.restart', action_id: 'act-2', state: 'succeeded', at: 1000010 }));
    b.on(`POST ${ADMIN_BASE}/actions/previews`, json(PREVIEW));
    b.on(`POST ${ADMIN_BASE}/actions/previews/prv-1/apply`, json(RESULT));
    await press(/^Preview Restart Broker primary/);
    await press('Confirm restart of Broker primary');
    expect(screen.getByText(/Requested, not done: the Backend recorded the request for node\.restart on node-3/)).toBeInTheDocument();
    expect(screen.getByText('Waiting for the node to report the end of node.restart. Not done yet.')).toBeInTheDocument();
    expect(screen.queryByText(/^Done:/)).toBeNull();
    // The node still says "requested": still not done.
    adm(b, '/nodes/node-3', json(withAction({ action: 'node.restart', action_id: 'act-4', state: 'requested', at: 1000010 })));
    await settle(ACTION_POLL_MS);
    expect(screen.queryByText(/^Done:/)).toBeNull();
    // Another restart's end is not this one's, even reported later with the same outcome: only act-4 is this request.
    adm(b, '/nodes/node-3', json(withAction({ action: 'node.restart', action_id: 'act-2', state: 'succeeded', at: 1000030 })));
    await settle(ACTION_POLL_MS);
    expect(screen.queryByText(/^Done:/)).toBeNull();
    // A last action that names no action (a draft.1 Backend's shape) is no one's: not this one's either.
    adm(b, '/nodes/node-3', json(withAction({ action: 'node.restart', state: 'succeeded', at: 1000040 })));
    await settle(ACTION_POLL_MS);
    expect(screen.queryByText(/^Done:/)).toBeNull();
    adm(b, '/nodes/node-3', json(withAction({ action: 'node.restart', action_id: 'act-4', state: 'succeeded', at: 1000020 })));
    await settle(ACTION_POLL_MS);
    expect(screen.getByText('Done: the node reports node.restart as succeeded.')).toBeInTheDocument();
    const reads = nodeGets(b);
    await settle(ACTION_POLL_MS * 5);
    expect(nodeGets(b)).toBe(reads);
  });

  it('a node that reports the restart as failed is told as failed', async () => {
    const b = createBackend();
    await open(b);
    b.on(`POST ${ADMIN_BASE}/actions/previews`, json(PREVIEW));
    b.on(`POST ${ADMIN_BASE}/actions/previews/prv-1/apply`, json(RESULT));
    await press(/^Preview Restart Broker primary/);
    await press('Confirm restart of Broker primary');
    adm(b, '/nodes/node-3', json(withAction({ action: 'node.restart', action_id: 'act-4', state: 'failed', at: 1000020 })));
    await settle(ACTION_POLL_MS);
    expect(screen.getByText('Not done: the node reports node.restart as failed.')).toBeInTheDocument();
    expect(screen.queryByText(/^Done:/)).toBeNull();
  });

  it('following stops after its limit and says it is not known; "Look again" is the person\'s choice', async () => {
    const b = createBackend();
    await open(b);
    b.on(`POST ${ADMIN_BASE}/actions/previews`, json(PREVIEW));
    b.on(`POST ${ADMIN_BASE}/actions/previews/prv-1/apply`, json(RESULT));
    await press(/^Preview Restart Broker primary/);
    await press('Confirm restart of Broker primary');
    adm(b, '/nodes/node-3', json(withAction({ action: 'node.restart', action_id: 'act-4', state: 'requested', at: 1000020 })));
    await settle(ACTION_POLL_LIMIT_MS + ACTION_POLL_MS);
    expect(screen.getByText(/has not reported the end of node\.restart within 60 s\. It is not known whether it happened\./)).toBeInTheDocument();
    const reads = nodeGets(b);
    await settle(ACTION_POLL_LIMIT_MS * 2);
    expect(nodeGets(b)).toBe(reads);
    expect(screen.queryByText(/^Done:/)).toBeNull();
  });

  it('leaving the page stops the following', async () => {
    const b = createBackend();
    await open(b);
    b.on(`POST ${ADMIN_BASE}/actions/previews`, json(PREVIEW));
    b.on(`POST ${ADMIN_BASE}/actions/previews/prv-1/apply`, json(RESULT));
    await press(/^Preview Restart Broker primary/);
    await press('Confirm restart of Broker primary');
    await settle(ACTION_POLL_MS);
    document.body.innerHTML = '';
    cleanup();
    const reads = nodeGets(b);
    await settle(ACTION_POLL_MS * 5);
    expect(nodeGets(b)).toBe(reads);
  });

  it('a preview the Backend calls stale is shown as stale, offers a fresh one and applies nothing by itself', async () => {
    const b = createBackend();
    await open(b);
    b.on(`POST ${ADMIN_BASE}/actions/previews`, json(PREVIEW), json({ ...PREVIEW, preview_id: 'prv-2' }));
    b.on(`POST ${ADMIN_BASE}/actions/previews/prv-1/apply`, apiError('stale_preview', 409, 'req-2', 'stale preview'));
    await press(/^Preview Restart Broker primary/);
    await press('Confirm restart of Broker primary');
    expect(screen.getByText('The preview is stale (stale_preview): stale preview (request ID req-2). Nothing was applied.')).toBeInTheDocument();
    await settle(ACTION_POLL_MS * 5);
    expect(posts(b, '/actions/previews')).toHaveLength(1);
    expect(posts(b, '/actions/previews/prv-1/apply')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /^Confirm restart/ })).toBeNull();
    await press('Make a fresh preview');
    expect(posts(b, '/actions/previews')).toHaveLength(2);
    expect(screen.getByText(/Preview prv-2 of node\.restart/)).toBeInTheDocument();
    // The fresh preview is not applied until it is confirmed.
    expect(posts(b, '/actions/previews/prv-2/apply')).toHaveLength(0);
  });

  it('a preview that lapsed while the page waited is shown as stale and is not sent', async () => {
    const b = createBackend();
    await open(b);
    b.on(`POST ${ADMIN_BASE}/actions/previews`, json(PREVIEW));
    b.on(`POST ${ADMIN_BASE}/actions/previews/prv-1/apply`, json(RESULT));
    await press(/^Preview Restart Broker primary/);
    await settle(300 * 1000 + 1);
    expect(screen.getByText(/The preview is stale \(preview_expired\)/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Confirm restart/ })).toBeNull();
    expect(posts(b, '/actions/previews/prv-1/apply')).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Make a fresh preview' })).toBeInTheDocument();
  });

  it('an unknown outcome offers "Check again" with the same key, and says the answer is the first one', async () => {
    const b = createBackend();
    await open(b);
    b.on(
      `POST ${ADMIN_BASE}/actions`,
      () => {
        throw new TypeError('network down');
      },
      json(DRAINED),
    );
    await press(/^Drain Broker primary/);
    await press('Confirm drain of Broker primary');
    expect(screen.getByText(/It is not known whether the Backend carried out node\.drain on Broker primary \(node-3\)/)).toBeInTheDocument();
    expect(screen.queryByText(/^Applied/)).toBeNull();
    await press('Check again');
    const sent = posts(b, '/actions');
    expect(sent).toHaveLength(2);
    expect(sent[1]!.headers.get('Idempotency-Key')).toBe(sent[0]!.headers.get('Idempotency-Key'));
    expect(sent[1]!.body).toBe(sent[0]!.body);
    expect(screen.getByText("This is the Backend's answer to the request sent before; it was done once.")).toBeInTheDocument();
    expect(screen.getByText(/Applied: the Backend answered/)).toBeInTheDocument();
  });

  it('a destructive apply with an unknown outcome checks again with the same key and the same token', async () => {
    const b = createBackend();
    await open(b);
    b.on(`POST ${ADMIN_BASE}/actions/previews`, json(PREVIEW));
    b.on(`POST ${ADMIN_BASE}/actions/previews/prv-1/apply`, () => new Response('bad gateway', { status: 502 }), json({ ...RESULT, result: 'applied' }));
    await press(/^Preview Restart Broker primary/);
    await press('Confirm restart of Broker primary');
    await press('Check again');
    const sent = posts(b, '/actions/previews/prv-1/apply');
    expect(sent).toHaveLength(2);
    expect(sent[1]!.headers.get('Idempotency-Key')).toBe(sent[0]!.headers.get('Idempotency-Key'));
    expect(sent[1]!.body).toBe(sent[0]!.body);
    expect(posts(b, '/actions/previews')).toHaveLength(1);
  });

  it('a refusal shows its title, code, message and request id, and is not "not served" or a failure', async () => {
    const b = createBackend();
    await open(b);
    b.on(`POST ${ADMIN_BASE}/actions`, apiError('invalid_state', 409, 'req-31', 'node is not in service'));
    await press(/^Drain Broker primary/);
    await press('Confirm drain of Broker primary');
    const note = screen.getByText(/Not in the right state/).closest('div')!;
    expect(note).toHaveTextContent('Not in the right state: node is not in service (code invalid_state, request ID req-31). Nothing was changed by this request.');
    expect(screen.queryByText('Not served')).toBeNull();
  });

  it('a refused preview, a Backend that does not serve the action and a failure are told apart', async () => {
    const b = createBackend();
    await open(b);
    b.on(`POST ${ADMIN_BASE}/actions/previews`, apiError('node_unreachable', 409, 'req-8', 'not connected'), () => new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain' } }));
    await press(/^Preview Restart Broker primary/);
    expect(screen.getByText(/The node is not reachable/).closest('div')).toHaveTextContent('request ID req-8');
    await press('Discard');
    await press(/^Preview Restart Broker primary/);
    expect(screen.getByText('Not served')).toBeInTheDocument();
    await press('Discard');
    b.on(`POST ${ADMIN_BASE}/actions`, apiError('unavailable', 503, 'req-9', 'the audit is down'));
    await press(/^Drain Broker primary/);
    await press('Confirm drain of Broker primary');
    expect(screen.getByText(/^node\.drain failed: the audit is down \(request ID req-9\)\./)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Check again' })).toBeNull();
  });

  it('is offline-safe: the controls are disabled while the Reader is offline', async () => {
    const b = createBackend();
    await open(b);
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    act(() => {
      window.dispatchEvent(new Event('offline'));
    });
    for (const btn of within(screen.getByRole('list', { name: 'Node actions' })).getAllByRole('button')) expect(btn).toBeDisabled();
  });

  it('never touches the devices: an action reads no device and sends no device write, and the fleet actions still name devices only', async () => {
    const b = createBackend();
    await open(b);
    b.on(`POST ${ADMIN_BASE}/actions`, json(DRAINED));
    b.on(`POST ${ADMIN_BASE}/actions/previews`, json(PREVIEW));
    b.on(`POST ${ADMIN_BASE}/actions/previews/prv-1/apply`, json({ ...RESULT, result: 'applied' }));
    const before = deviceCalls(b);
    await press(/^Drain Broker primary/);
    await press('Confirm drain of Broker primary');
    await press('Discard');
    await press(/^Preview Restart Broker primary/);
    await press('Confirm restart of Broker primary');
    await settle(ACTION_POLL_MS * 2);
    expect(deviceCalls(b)).toBe(before);
    expect(b.calls.filter((c) => c.method === 'POST').every((c) => c.path.startsWith(ADMIN_BASE))).toBe(true);
    expect(b.calls.filter((c) => /\/devices\/node-|\/jobs\?device_id=node-/.test(c.path))).toEqual([]);
    expect(document.body.textContent).not.toMatch(/Upgrade All|Health Ping/);
  });
});
