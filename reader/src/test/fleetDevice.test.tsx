import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { createApiClient } from '../api/client';
import { DM_BASE, type DmCapabilities, type DmDevice, type DmDeviceCapabilities, type DmFleetSummary, type DmJob } from '../api/deviceManagement';
import { AuthContext, type AuthValue } from '../auth/AuthContext';
import { Shell } from '../App';
import { formatBackendTime } from '../fleet/inventory';
import { JOB_POLL_LIMIT_MS, JOB_POLL_MS } from '../fleet/reads';
import device from '../../../contracts/device-management/v1/fixtures/device.json';
import fleetInventory from '../../../contracts/device-management/v1/fixtures/fleet-inventory.json';
import auditPage from '../../../contracts/device-management/v1/fixtures/audit-page.json';
import { createBackend, json, sessionWith, type Backend } from './backend';

/*
 * The device page's reads (Fleet workspace): Health, Diagnostics and Log read jobs followed to their
 * end, the job history with its cancel, the audit, and each section's own refusal.
 */

type Op = DmDeviceCapabilities['operations'][number];
const op = (operation: Op['operation'], availability: Op['availability'] = 'available', allowed = true, reason?: string): Op =>
  ({ operation, allowed, availability, ...(reason ? { reason } : {}) }) as Op;
const ALL_OPS = [op('device.read'), op('health.read'), op('diagnostics.read'), op('logs.read'), op('audit.read')];

const devCaps = (operations: Op[] = ALL_OPS): DmDeviceCapabilities =>
  ({ device_id: 'dev-1', fleet_id: 'fl-a', role: 'companion', principals: ['fleet_owner'], needs_recovery: false, operations }) as DmDeviceCapabilities;
const capsOf = (devices: DmDeviceCapabilities[], features: DmCapabilities['features'] = []): DmCapabilities =>
  ({
    contract: 'mecon-device-management/1.0.0-draft.5',
    caller: { user_id: 'u-owner-a', is_admin: false, owned_fleets: ['fl-a'] },
    features,
    devices,
  }) as DmCapabilities;

const T0 = 1_000_000;
function job(id: string, over: Partial<DmJob> = {}): DmJob {
  return {
    id,
    operation: 'health.read',
    device_id: 'dev-1',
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
const outcome = (reason: NonNullable<DmJob['outcome']>['reason'], atS = T0 + 30) => ({ reason, device_status: null, at: atS });
const accepted = (j: DmJob) => json({ audit_id: 'aud-9', job: j }, 202);
const err = (status: number, code: string, message: string, request_id = 'req-7') => json({ code, message, request_id, retryable: false }, status);
const t = formatBackendTime;

const route = (b: Backend, method: string, path: string, ...r: Array<() => Response>) => b.on(`${method} ${DM_BASE}${path}`, ...r);

/** An older Backend (no fleet reads): the device page's offers come from the capabilities. */
function backend(opts: { caps?: DmCapabilities; jobs?: DmJob[] } = {}): Backend {
  const b = createBackend();
  route(b, 'GET', '/fleets', () => new Response('Not Found', { status: 404 }));
  route(b, 'GET', '/capabilities', json(opts.caps ?? capsOf([devCaps()])));
  route(b, 'GET', '/devices/dev-1', json({ ...(device as unknown as DmDevice), device_id: 'dev-1', fleet_id: 'fl-a' }));
  route(b, 'GET', '/jobs?device_id=dev-1', json({ jobs: opts.jobs ?? [] }));
  route(b, 'GET', '/audit?device_id=dev-1', json({ entries: [] }));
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
const logGroup = () => within(screen.getByRole('group', { name: 'Log' }));
const count = (b: Backend, key: string) => b.count(`${key.split(' ')[0]} ${DM_BASE}${key.split(' ')[1]}`);

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('device page: reads', () => {
  it('follows a health read through dispatched and running to its result, and shows only the typed fields', async () => {
    const b = backend();
    route(b, 'POST', '/devices/dev-1/reads', accepted(job('job-1')));
    route(
      b,
      'GET',
      '/jobs/job-1',
      json(job('job-1', { state: 'dispatched' })),
      json(job('job-1', { state: 'running' })),
      json(job('job-1', { state: 'succeeded', outcome: outcome('device_final'), result: { kind: 'health', battery_mv: 4012, note: 'PLANTED-9c1' } })),
    );
    mount(b);
    await settle();
    fireEvent.click(region('Health').getByRole('button', { name: 'Read health' }));
    await settle();
    const post = b.callsTo(`POST ${DM_BASE}/devices/dev-1/reads`);
    expect(post).toHaveLength(1);
    expect(JSON.parse(post[0]!.body!)).toEqual({ operation: 'health.read' });
    expect(post[0]!.headers.get('Idempotency-Key')).toMatch(/^dm-/);
    expect(region('Health').getByText('Health read job-1: Accepted by the Backend, not yet sent to the device.')).toBeInTheDocument();
    // A started read reads the job history again.
    expect(count(b, 'GET /jobs?device_id=dev-1')).toBe(2);

    await settle(JOB_POLL_MS);
    expect(region('Health').getByText('Health read job-1: Sent to the device, no answer yet. Sent is not done.')).toBeInTheDocument();
    expect(region('Health').queryByText(/Succeeded/)).toBeNull();
    expect(region('Health').queryByRole('button', { name: 'Read health' })).toBeNull();

    await settle(JOB_POLL_MS);
    expect(region('Health').getByText('Health read job-1: The device is working on it, no result yet.')).toBeInTheDocument();
    expect(region('Health').queryByText(/Result of/)).toBeNull();

    await settle(JOB_POLL_MS);
    expect(region('Health').getByText(`Health read job-1: Succeeded at ${t(T0 + 30)}.`)).toBeInTheDocument();
    expect(region('Health').getByText(`Result of ${t(T0 + 30)}, as the device reported it.`)).toBeInTheDocument();
    expect(region('Health').getByText('The result holds 2 more fields that the contract does not define; the Reader does not show them.')).toBeInTheDocument();
    // An untyped member is never printed.
    expect(screen.queryByText(/PLANTED-9c1|4012/)).toBeNull();
    expect(region('Health').getByRole('button', { name: 'Read health' })).toBeInTheDocument();
    // It ended: no more polling.
    const polled = count(b, 'GET /jobs/job-1');
    await settle(JOB_POLL_MS * 3);
    expect(count(b, 'GET /jobs/job-1')).toBe(polled);
  });

  it('says a read that expired was never delivered', async () => {
    const b = backend();
    route(b, 'POST', '/devices/dev-1/reads', accepted(job('job-2', { operation: 'diagnostics.read' })));
    route(b, 'GET', '/jobs/job-2', json(job('job-2', { operation: 'diagnostics.read', state: 'expired', outcome: outcome('expiry', T0 + 600) })));
    mount(b);
    await settle();
    fireEvent.click(region('Diagnostics').getByRole('button', { name: 'Read diagnostics' }));
    await settle(JOB_POLL_MS);
    expect(region('Diagnostics').getByText(`Diagnostics read job-2: Expired at ${t(T0 + 600)}: it was never delivered to the device.`)).toBeInTheDocument();
    expect(region('Diagnostics').queryByText(/Result of/)).toBeNull();
    expect(region('Diagnostics').getByRole('button', { name: 'Read diagnostics' })).toBeInTheDocument();
  });

  it('says a failed read failed, with its reason', async () => {
    const b = backend();
    route(b, 'POST', '/devices/dev-1/reads', accepted(job('job-3')));
    route(b, 'GET', '/jobs/job-3', json(job('job-3', { state: 'failed', outcome: outcome('device_final') })));
    mount(b);
    await settle();
    fireEvent.click(region('Health').getByRole('button', { name: 'Read health' }));
    await settle(JOB_POLL_MS);
    expect(region('Health').getByText(`Health read job-3: Failed at ${t(T0 + 30)} (device_final).`)).toBeInTheDocument();
    expect(region('Health').queryByText(/Succeeded/)).toBeNull();
  });

  it('shows silence as not known, never as done, and looks again only on request', async () => {
    const b = backend();
    route(b, 'POST', '/devices/dev-1/reads', accepted(job('job-4', { operation: 'diagnostics.read' })));
    route(b, 'GET', '/jobs/job-4', json(job('job-4', { operation: 'diagnostics.read', state: 'dispatched' })));
    mount(b);
    await settle();
    fireEvent.click(region('Diagnostics').getByRole('button', { name: 'Read diagnostics' }));
    await settle(JOB_POLL_LIMIT_MS + JOB_POLL_MS * 2);
    const polled = count(b, 'GET /jobs/job-4');
    expect(polled).toBeLessThanOrEqual(JOB_POLL_LIMIT_MS / JOB_POLL_MS + 1);
    expect(region('Diagnostics').getByText('No answer came while the Reader waited. The outcome is not known yet.')).toBeInTheDocument();
    expect(region('Diagnostics').getByText('Diagnostics read job-4: Sent to the device, no answer yet. Sent is not done.')).toBeInTheDocument();
    expect(region('Diagnostics').queryByRole('button', { name: 'Read diagnostics' })).toBeNull();
    await settle(JOB_POLL_MS * 5);
    expect(count(b, 'GET /jobs/job-4')).toBe(polled);
    fireEvent.click(region('Diagnostics').getByRole('button', { name: 'Look again' }));
    await settle(JOB_POLL_MS);
    expect(count(b, 'GET /jobs/job-4')).toBe(polled + 1);
    expect(count(b, 'POST /devices/dev-1/reads')).toBe(1);
  });

  it('says unsupported and not offered, with no button', async () => {
    const ops = [op('device.read'), op('health.read', 'unsupported', true, 'The device does not advertise health.read.'), op('diagnostics.read', 'available', false), op('logs.read')];
    const b = backend({ caps: capsOf([devCaps(ops)], [{ name: 'log_read', state: 'not_enabled' }]) });
    mount(b);
    await settle();
    expect(region('Health').getByText('This device does not support a health read. The device does not advertise health.read.')).toBeInTheDocument();
    expect(region('Health').queryByRole('button')).toBeNull();
    expect(region('Diagnostics').getByText('A diagnostics read is not offered to you for this device.')).toBeInTheDocument();
    expect(region('Diagnostics').queryByRole('button')).toBeNull();
    expect(logGroup().getByText('Not offered by this Backend.')).toBeInTheDocument();
    expect(logGroup().queryByRole('button', { hidden: true })).toBeNull();
    expect(region('Audit').getByText('An audit read is not offered to you for this device.')).toBeInTheDocument();
    expect(count(b, 'GET /audit?device_id=dev-1')).toBe(0);
    expect(screen.getByText(/Not offered by this Backend: device management has no console operation/)).toBeInTheDocument();
  });

  it('a read the Backend answers unsupported (501) makes no job and offers no button', async () => {
    const b = backend();
    route(b, 'POST', '/devices/dev-1/reads', err(501, 'unsupported', 'No health capability'));
    mount(b);
    await settle();
    fireEvent.click(region('Health').getByRole('button', { name: 'Read health' }));
    await settle();
    expect(region('Health').getByText('The Backend answered that this device does not support a health read (No health capability). No job was made.')).toBeInTheDocument();
    expect(region('Health').queryByRole('button')).toBeNull();
  });

  it('shows the last log read of the history, and a new log read\'s lines with their time', async () => {
    const old = job('job-8', { operation: 'logs.read', state: 'succeeded', outcome: outcome('device_final', T0 - 100), args: { lines: 2 }, result: { kind: 'logs', lines: ['boot ok', 'radio up'] } });
    const b = backend({ jobs: [old] });
    route(b, 'POST', '/devices/dev-1/reads', accepted(job('job-9', { operation: 'logs.read' })));
    route(b, 'GET', '/jobs/job-9', json(job('job-9', { operation: 'logs.read', state: 'succeeded', outcome: outcome('device_final'), result: { kind: 'logs', lines: ['wifi joined', 'bad\u0007line'] } })));
    mount(b);
    await settle();
    expect(logGroup().getByText(`Log read job-8: Succeeded at ${t(T0 - 100)}.`)).toBeInTheDocument();
    expect(within(logGroup().getByRole('list', { name: 'Log lines', hidden: true })).getAllByRole('listitem', { hidden: true }).map((l) => l.textContent)).toEqual(['boot ok', 'radio up']);
    fireEvent.click(logGroup().getByRole('button', { name: 'Read the log', hidden: true }));
    await settle(JOB_POLL_MS);
    expect(logGroup().getByText(`Result of ${t(T0 + 30)}, as the device reported it.`)).toBeInTheDocument();
    expect(within(logGroup().getByRole('list', { name: 'Log lines', hidden: true })).getAllByRole('listitem', { hidden: true }).map((l) => l.textContent)).toEqual(['wifi joined']);
    expect(logGroup().getByText('1 line does not fit the contract and is not shown.')).toBeInTheDocument();
  });

  it('renders a hostile log line as text', async () => {
    const hostile = '<img src=x onerror=alert(1)>';
    const b = backend({ jobs: [job('job-8', { operation: 'logs.read', state: 'succeeded', outcome: outcome('device_final'), result: { kind: 'logs', lines: [hostile] } })] });
    const view = mount(b);
    await settle();
    const lines = within(logGroup().getByRole('list', { name: 'Log lines', hidden: true })).getAllByRole('listitem', { hidden: true });
    expect(lines.map((l) => l.textContent)).toEqual([hostile]);
    expect(view.container.querySelector('img[src="x"]')).toBeNull();
  });

  it('stops polling when the page goes away', async () => {
    const b = backend();
    route(b, 'POST', '/devices/dev-1/reads', accepted(job('job-1')));
    route(b, 'GET', '/jobs/job-1', json(job('job-1', { state: 'dispatched' })));
    const view = mount(b);
    await settle();
    fireEvent.click(region('Health').getByRole('button', { name: 'Read health' }));
    await settle(JOB_POLL_MS);
    expect(count(b, 'GET /jobs/job-1')).toBe(1);
    view.unmount();
    await settle(JOB_POLL_MS * 5);
    expect(count(b, 'GET /jobs/job-1')).toBe(1);
  });
});

describe('device page: job history', () => {
  const update = (id: string, state: DmJob['state'], phase: string, over: Partial<DmJob> = {}) =>
    job(id, {
      operation: 'firmware.update',
      state,
      expires_at: T0 + 604800,
      update: { release_id: 'rel-2', from_version: '0.3.20', to_version: '0.4.0', method: 'ota', phase, percent: null, recovery: null },
      ...over,
    } as Partial<DmJob>);
  const HISTORY = [
    job('job-4', { state: 'succeeded', created_at: T0 - 50, outcome: outcome('device_final', T0 - 40), result: { kind: 'health' } }),
    update('job-5', 'dispatched', 'offered', { created_at: T0 + 10 }),
    job('job-6', { state: 'dispatched', created_at: T0 + 5 }),
    // An update that expired while still queued: finished, so nothing to cancel.
    update('job-3', 'expired', 'queued', { created_at: T0 - 90, outcome: outcome('expiry') }),
    job('job-7', { state: 'accepted', created_at: T0 + 20 }),
    // An update not yet writing whose cancel was already asked: a second cancel is not offered.
    update('job-2', 'dispatched', 'queued', { created_at: T0 - 95, cancel_requested_at: T0 - 60 }),
  ];
  const jobsList = () => within(screen.getByRole('list', { name: 'Jobs' }));
  const item = (id: string) => within(jobsList().getByText(new RegExp(` ${id}$`), { selector: "strong" }).closest('li')!);

  it('lists the device\'s jobs newest first, and offers a cancel only while the contract allows one', async () => {
    const b = backend({ jobs: HISTORY });
    mount(b);
    await settle();
    expect(jobsList().getAllByRole('listitem').map((li) => li.querySelector('strong')!.textContent)).toEqual([
      'Health read job-7',
      'Firmware update job-5',
      'Health read job-6',
      'Health read job-4',
      'Firmware update job-3',
      'Firmware update job-2',
    ]);
    expect(item('job-2').getByText(`Cancel asked at ${t(T0 - 60)}; not cancelled until the device confirms.`)).toBeInTheDocument();
    expect(jobsList().getAllByRole('button').map((x) => x.textContent)).toEqual(['Cancel job-7', 'Cancel job-5']);
    expect(item('job-6').getByText(/Sent, no answer yet/)).toBeInTheDocument();
    expect(item('job-3').getByText(/Expired/)).toBeInTheDocument();
  });

  it('a confirmed cancel of a sent update is a request until the device confirms, then cancelled', async () => {
    const b = backend({ jobs: HISTORY });
    route(b, 'POST', '/jobs/job-5/cancel', json(update('job-5', 'dispatched', 'offered', { created_at: T0 + 10, cancel_requested_at: T0 + 40 }), 202));
    route(b, 'GET', '/jobs/job-5', json(update('job-5', 'cancelled', 'cancelled', { created_at: T0 + 10, cancel_requested_at: T0 + 40, outcome: outcome('device_confirmed', T0 + 70) })));
    mount(b);
    await settle();
    fireEvent.click(item('job-5').getByRole('button', { name: 'Cancel job-5' }));
    // Nothing is sent before the confirmation; "Keep it" sends nothing.
    expect(count(b, 'POST /jobs/job-5/cancel')).toBe(0);
    fireEvent.click(within(screen.getByRole('group', { name: 'Confirm cancelling Firmware update job-5' })).getByRole('button', { name: 'Keep it' }));
    expect(screen.queryByRole('group', { name: /Confirm cancelling/ })).toBeNull();
    fireEvent.click(item('job-5').getByRole('button', { name: 'Cancel job-5' }));
    fireEvent.click(within(screen.getByRole('group', { name: 'Confirm cancelling Firmware update job-5' })).getByRole('button', { name: 'Cancel the job' }));
    await settle();
    expect(count(b, 'POST /jobs/job-5/cancel')).toBe(1);
    const call = b.callsTo(`POST ${DM_BASE}/jobs/job-5/cancel`)[0]!;
    expect(call.body).toBeNull();
    expect(item('job-5').getByText(/Sent, no answer yet/)).toBeInTheDocument();
    expect(item('job-5').getByText(`Cancel asked at ${t(T0 + 40)}; not cancelled until the device confirms.`)).toBeInTheDocument();
    expect(item('job-5').getByText(/The Backend recorded the cancel; the device is to confirm/)).toBeInTheDocument();
    expect(item('job-5').queryByRole('button')).toBeNull();
    await settle(JOB_POLL_MS);
    expect(item('job-5').getByText(/· Cancelled$/)).toBeInTheDocument();
    expect(item('job-5').queryByText(/not cancelled until the device confirms/)).toBeNull();
  });

  it('a cancel before dispatch is cancelled at once, as the Backend answers', async () => {
    const b = backend({ jobs: HISTORY });
    route(b, 'POST', '/jobs/job-7/cancel', json(job('job-7', { state: 'cancelled', created_at: T0 + 20, outcome: outcome('caller_before_dispatch', T0 + 25) })));
    mount(b);
    await settle();
    fireEvent.click(item('job-7').getByRole('button', { name: 'Cancel job-7' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel the job' }));
    await settle();
    expect(item('job-7').getByText(`The Backend answered: Cancelled at ${t(T0 + 25)} (caller_before_dispatch).`)).toBeInTheDocument();
    expect(item('job-7').queryByRole('button')).toBeNull();
  });

  it('a refused cancel reads the job again and shows where it is now, with the refusal', async () => {
    const b = backend({ jobs: HISTORY });
    route(b, 'POST', '/jobs/job-5/cancel', err(409, 'not_cancellable', 'The update is writing', 'req-9'));
    route(b, 'GET', '/jobs/job-5', json(update('job-5', 'running', 'transferring', { created_at: T0 + 10, updated_at: T0 + 45 })));
    mount(b);
    await settle();
    fireEvent.click(item('job-5').getByRole('button', { name: 'Cancel job-5' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel the job' }));
    await settle();
    expect(count(b, 'GET /jobs/job-5')).toBe(1);
    expect(
      item('job-5').getByText('Cancel refused: The update is writing (request ID req-9). The job now: The device is working on it, no result yet.'),
    ).toBeInTheDocument();
    expect(item('job-5').getByText(/· Running$/)).toBeInTheDocument();
    // Writing: nothing left to cancel, so no Cancel again.
    expect(item('job-5').queryByRole('button')).toBeNull();
    expect(item('job-5').queryByText(/Cancelled/)).toBeNull();
  });

  it('a refused cancel offers Cancel again only if the job read again still allows it', async () => {
    const b = backend({ jobs: HISTORY });
    route(b, 'POST', '/jobs/job-5/cancel', err(503, 'unavailable', 'Audit down', 'req-4'));
    route(b, 'GET', '/jobs/job-5', json(update('job-5', 'dispatched', 'offered', { created_at: T0 + 10 })));
    mount(b);
    await settle();
    fireEvent.click(item('job-5').getByRole('button', { name: 'Cancel job-5' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel the job' }));
    await settle();
    expect(item('job-5').getByText(/^Cancel refused: Audit down \(request ID req-4\)\. The job now: Sent to the device/)).toBeInTheDocument();
    expect(item('job-5').getByRole('button', { name: 'Cancel job-5' })).toBeInTheDocument();
  });

  it('a cancel answered 404 is "not found", told apart from a refusal, and not offered again', async () => {
    const b = backend({ jobs: HISTORY });
    route(b, 'POST', '/jobs/job-5/cancel', err(404, 'not_found', 'No such job', 'req-5'));
    mount(b);
    await settle();
    fireEvent.click(item('job-5').getByRole('button', { name: 'Cancel job-5' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel the job' }));
    await settle();
    expect(item('job-5').getByText('Cancel not found: the Backend knows no such job of yours (No such job, request ID req-5).')).toBeInTheDocument();
    expect(item('job-5').queryByText(/Cancel refused/)).toBeNull();
    expect(item('job-5').queryByRole('button')).toBeNull();
    expect(count(b, 'GET /jobs/job-5')).toBe(0);
  });

  it('a double press of "Cancel the job" sends one cancel', async () => {
    const b = backend({ jobs: HISTORY });
    route(b, 'POST', '/jobs/job-7/cancel', json(job('job-7', { state: 'cancelled', created_at: T0 + 20, outcome: outcome('caller_before_dispatch', T0 + 25) })));
    mount(b);
    await settle();
    fireEvent.click(item('job-7').getByRole('button', { name: 'Cancel job-7' }));
    const yes = screen.getByRole('button', { name: 'Cancel the job' });
    fireEvent.click(yes);
    fireEvent.click(yes);
    await settle();
    expect(count(b, 'POST /jobs/job-7/cancel')).toBe(1);
  });

  it('a cancel whose outcome is unknown says so, never cancelled, and looks at the job only on request', async () => {
    const b = backend({ jobs: HISTORY });
    route(b, 'POST', '/jobs/job-5/cancel', () => new Response('Bad Gateway', { status: 502 }));
    route(
      b,
      'GET',
      '/jobs/job-5',
      err(503, 'unavailable', 'Busy'),
      json(update('job-5', 'dispatched', 'offered', { created_at: T0 + 10, cancel_requested_at: T0 + 40, updated_at: T0 + 40 })),
    );
    mount(b);
    await settle();
    fireEvent.click(item('job-5').getByRole('button', { name: 'Cancel job-5' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel the job' }));
    await settle();
    expect(item('job-5').getByText(/It is not known whether the cancel reached the Backend\./)).toBeInTheDocument();
    expect(item('job-5').queryByText(/Cancelled|recorded the cancel/)).toBeNull();
    expect(count(b, 'POST /jobs/job-5/cancel')).toBe(1);
    expect(count(b, 'GET /jobs/job-5')).toBe(0);
    fireEvent.click(item('job-5').getByRole('button', { name: 'Look at the job' }));
    await settle();
    expect(item('job-5').getByText(/Could not read the job: Busy\./)).toBeInTheDocument();
    fireEvent.click(item('job-5').getByRole('button', { name: 'Look at the job' }));
    await settle();
    expect(item('job-5').getByText(`Cancel asked at ${t(T0 + 40)}; not cancelled until the device confirms.`)).toBeInTheDocument();
    expect(item('job-5').queryByRole('button')).toBeNull();
    expect(count(b, 'POST /jobs/job-5/cancel')).toBe(1);
  });

  it('offers no cancel on an enrolment another account opened', async () => {
    const enrol = (id: string, caller_id: string) => job(id, { operation: 'device.enrol', state: 'accepted', caller_id, created_at: T0 + 30, expires_at: T0 + 900 });
    const b = backend({ jobs: [enrol('job-11', 'u-other'), enrol('job-12', 'u-owner-a')] });
    mount(b);
    await settle();
    expect(jobsList().getAllByRole('button').map((x) => x.textContent)).toEqual(['Cancel job-12']);
  });

  it('the history follows a read to its end: no cancel on a job the page knows has ended', async () => {
    const started = job('job-1');
    const b = backend();
    route(b, 'GET', '/jobs?device_id=dev-1', json({ jobs: [] }), json({ jobs: [started] }));
    route(b, 'POST', '/devices/dev-1/reads', accepted(started));
    route(b, 'GET', '/jobs/job-1', json(job('job-1', { state: 'succeeded', updated_at: T0 + 30, outcome: outcome('device_final'), result: { kind: 'health' } })));
    mount(b);
    await settle();
    fireEvent.click(region('Health').getByRole('button', { name: 'Read health' }));
    await settle();
    // The list read again right after the start holds the job as accepted, cancellable.
    expect(item('job-1').getByText(/· Accepted, not sent$/)).toBeInTheDocument();
    expect(item('job-1').getByRole('button', { name: 'Cancel job-1' })).toBeInTheDocument();
    await settle(JOB_POLL_MS);
    expect(region('Health').getByText(`Health read job-1: Succeeded at ${t(T0 + 30)}.`)).toBeInTheDocument();
    expect(item('job-1').getByText(/· Succeeded$/)).toBeInTheDocument();
    expect(item('job-1').queryByRole('button')).toBeNull();
    // A later read of the list that still says accepted does not bring the old state back.
    fireEvent.click(region('Jobs').getByRole('button', { name: 'Read jobs again' }));
    await settle();
    expect(item('job-1').getByText(/· Succeeded$/)).toBeInTheDocument();
    expect(item('job-1').queryByRole('button')).toBeNull();
  });

  it('the history follows a listed open read that the page picks up', async () => {
    const b = backend({ jobs: [job('job-1')] });
    route(b, 'GET', '/jobs/job-1', json(job('job-1', { state: 'succeeded', updated_at: T0 + 30, outcome: outcome('device_final'), result: { kind: 'health' } })));
    mount(b);
    await settle();
    expect(item('job-1').getByRole('button', { name: 'Cancel job-1' })).toBeInTheDocument();
    await settle(JOB_POLL_MS);
    expect(region('Health').getByText(`Health read job-1: Succeeded at ${t(T0 + 30)}.`)).toBeInTheDocument();
    expect(item('job-1').getByText(/· Succeeded$/)).toBeInTheDocument();
    expect(item('job-1').queryByRole('button')).toBeNull();
  });
});

describe('device page: audit and refusals', () => {
  it('reads the device\'s audit, ids only, and the entries after the last one on request', async () => {
    const b = backend();
    route(b, 'GET', '/audit?device_id=dev-1', json(auditPage));
    route(b, 'GET', '/audit?device_id=dev-1&after=aud-2', json({ entries: [] }));
    mount(b);
    await settle();
    const entries = within(region('Audit').getByRole('list', { name: 'Audit entries' }));
    expect(entries.getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      `Job requested · ${t(T0)} · by u-owner-aentry aud-1 · job job-1 · request req-1`,
      `Job cancelled · ${t(T0)} · by u-owner-aentry aud-2 · job job-1 · request req-2`,
    ]);
    fireEvent.click(region('Audit').getByRole('button', { name: 'Read later entries' }));
    await settle();
    expect(count(b, 'GET /audit?device_id=dev-1&after=aud-2')).toBe(1);
    expect(region('Audit').getByText('No later entries.')).toBeInTheDocument();
  });

  it('a refused or failed section is that section\'s alone; the rest of the page works', async () => {
    const b = backend();
    route(b, 'GET', '/audit?device_id=dev-1', err(403, 'forbidden', 'Not an owner of this fleet'));
    route(b, 'GET', '/jobs?device_id=dev-1', err(503, 'unavailable', 'Jobs busy'), json({ jobs: [] }));
    route(b, 'POST', '/devices/dev-1/reads', accepted(job('job-1')));
    route(b, 'GET', '/jobs/job-1', json(job('job-1', { state: 'dispatched' })));
    mount(b);
    await settle();
    expect(screen.getByRole('heading', { level: 2, name: 'dev-1' })).toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Device' })).toBeInTheDocument();
    expect(region('Audit').getByText('The Backend refused the audit: Not an owner of this fleet')).toBeInTheDocument();
    expect(region('Jobs').getByText('Jobs busy')).toBeInTheDocument();
    fireEvent.click(region('Health').getByRole('button', { name: 'Read health' }));
    await settle();
    expect(region('Health').getByText('Health read job-1: Accepted by the Backend, not yet sent to the device.')).toBeInTheDocument();
    expect(region('Jobs').getByText('You have asked no job of this device.')).toBeInTheDocument();
    expect(region('Audit').getByText('The Backend refused the audit: Not an owner of this fleet')).toBeInTheDocument();
  });

  it('on the inventory path, a page opened offline reads the capabilities once it is online, and a failed read can be tried again', async () => {
    const b = createBackend();
    const fleet: DmFleetSummary = { fleet_id: 'fl-a', name: 'North fleet', device_count: 1, owner_count: 1, health_policy: { every_s: 86400 } };
    route(b, 'GET', '/fleets', json({ items: [fleet] }));
    route(b, 'GET', '/fleets/fl-a/devices?limit=200', json({ items: [fleetInventory.items[0]], next_cursor: null }));
    route(b, 'GET', '/capabilities?device_id=dev-1', err(503, 'unavailable', 'Capabilities busy'), json(capsOf([devCaps()])));
    route(b, 'GET', '/jobs?device_id=dev-1', json({ jobs: [] }));
    route(b, 'GET', '/audit?device_id=dev-1', json({ entries: [] }));
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    mount(b, '/fleet');
    await settle();
    online.mockReturnValue(false);
    act(() => {
      window.dispatchEvent(new Event('offline'));
    });
    fireEvent.click(within(screen.getByRole('region', { name: 'Devices' })).getByRole('link', { name: /Synthetic node one/ }));
    await settle();
    expect(screen.getByRole('heading', { level: 2, name: 'dev-1' })).toBeInTheDocument();
    expect(count(b, 'GET /capabilities?device_id=dev-1')).toBe(0);
    expect(region('Health').getByText('Learning what this device offers…')).toBeInTheDocument();
    online.mockReturnValue(true);
    act(() => {
      window.dispatchEvent(new Event('online'));
    });
    await settle();
    expect(count(b, 'GET /capabilities?device_id=dev-1')).toBe(1);
    expect(screen.getByText('Could not learn what this device offers: Capabilities busy')).toBeInTheDocument();
    expect(region('Health').queryByRole('button')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await settle();
    expect(count(b, 'GET /capabilities?device_id=dev-1')).toBe(2);
    expect(region('Health').getByRole('button', { name: 'Read health' })).toBeInTheDocument();
    expect(screen.queryByText(/Could not learn what this device offers/)).toBeNull();
  });

  it('on the inventory path reads the device\'s capabilities once; their refusal leaves the reads unknown and the jobs listed', async () => {
    const b = createBackend();
    const fleet: DmFleetSummary = { fleet_id: 'fl-a', name: 'North fleet', device_count: 1, owner_count: 1, health_policy: { every_s: 86400 } };
    route(b, 'GET', '/fleets', json({ items: [fleet] }));
    route(b, 'GET', '/fleets/fl-a/devices?limit=200', json({ items: [fleetInventory.items[0]], next_cursor: null }));
    route(b, 'GET', '/capabilities?device_id=dev-1', err(404, 'not_found', 'No such device'));
    route(b, 'GET', '/jobs?device_id=dev-1', json({ jobs: [job('job-4', { state: 'succeeded', outcome: outcome('device_final'), result: { kind: 'health' } })] }));
    mount(b);
    await settle();
    expect(count(b, 'GET /capabilities?device_id=dev-1')).toBe(1);
    expect(region('Health').getByText('Whether this device offers a health read is not known: No such device')).toBeInTheDocument();
    expect(region('Health').queryByRole('button')).toBeNull();
    expect(region('Audit').getByText('Whether this device offers an audit read is not known: No such device')).toBeInTheDocument();
    expect(region('Jobs').getByText('Health read job-4')).toBeInTheDocument();
    await settle(JOB_POLL_MS * 3);
    expect(count(b, 'GET /capabilities?device_id=dev-1')).toBe(1);
  });
});
