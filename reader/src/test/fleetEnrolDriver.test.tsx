import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { createApiClient } from '../api/client';
import { deviceManagementFor, DM_BASE, type DmCapabilities } from '../api/deviceManagement';
import { AuthContext, type AuthValue } from '../auth/AuthContext';
import { AddDevice } from '../fleet/AddDevice';
import { EnrolDriverContext, type EnrolDriver } from '../fleet/enrol';
import { createUsbEnrolDriver } from '../device/enrolDriver';
import { serialRig } from '../device/rig.test-util';
import { EnrolPeer, SIM_DEVICE_ID, SIM_NODE_KEY, type EnrolPeerOptions } from '../device/sim/enrolPeer';
import capabilities from '../../../contracts/device-management/v1/fixtures/capabilities.json';
import enrolmentOpen from '../../../contracts/device-management/v1/fixtures/enrolment-open.json';
import enrolmentBound from '../../../contracts/device-management/v1/fixtures/enrolment-bound.json';
import enrolmentCompleted from '../../../contracts/device-management/v1/fixtures/enrolment-completed.json';
import { createBackend, json, sessionWith, type Backend } from './backend';

/*
 * Add Device with the real USB enrolment driver over a SIMULATED serial line and device (synthetic ids
 * and keys, no real board). The Backend is a mock serving the contract's fixtures. Not hardware verified.
 */

const NONCE = enrolmentOpen.binding_nonce;
const route = (b: Backend, method: string, path: string, ...r: Array<() => Response>) => b.on(`${method} ${DM_BASE}${path}`, ...r);
const calls = (b: Backend, method: string, path: string) => b.callsTo(`${method} ${DM_BASE}${path}`);

/** The contract's bound answer, as the Backend would give it to the simulated device: its key, and no steps before the provisioning unless `withSteps`. */
const boundForSim = (withSteps = false) => {
  const dep = { ...enrolmentBound.provisioning.deployment, node_public_key: SIM_NODE_KEY };
  const deployment_text = JSON.stringify({ ...JSON.parse(enrolmentBound.provisioning.deployment_text), node_public_key: SIM_NODE_KEY });
  return { ...enrolmentBound, provisioning: { ...enrolmentBound.provisioning, before: withSteps ? enrolmentBound.provisioning.before : [], deployment: dep, deployment_text } };
};

function backend(bound = boundForSim()): Backend {
  const b = createBackend();
  route(b, 'POST', '/fleets/fl-a/enrolments', json(enrolmentOpen, 201));
  route(b, 'POST', '/enrolments/enr-1/bind', json(bound, 200));
  route(b, 'POST', '/enrolments/enr-1/confirm', json(enrolmentCompleted, 200));
  return b;
}

function setNav(props: Record<string, unknown>) {
  for (const k of ['serial', 'bluetooth']) {
    if (k in props) Object.defineProperty(navigator, k, { value: props[k], configurable: true });
    else delete (navigator as unknown as Record<string, unknown>)[k];
  }
}

function mount(b: Backend, driver: EnrolDriver | null) {
  const session = sessionWith({ fleet: 'available', admin: 'unavailable' } as never);
  const api = createApiClient({ fetchImpl: b.fetchMock as unknown as typeof fetch, initialCapabilities: session.capabilities });
  const value = { status: 'signedIn', session, devices: { status: 'idle' }, api, refreshSession: async () => null, loadDevices: async () => {} } as unknown as AuthValue;
  const dm = deviceManagementFor(api, b.fetchMock as unknown as typeof fetch);
  const caps = { ...(capabilities as unknown as DmCapabilities), caller: { user_id: 'u-owner-a', is_admin: false, owned_fleets: ['fl-a'] }, devices: [] } as DmCapabilities;
  const onAdded = vi.fn();
  const ui = render(
    <AuthContext.Provider value={value}>
      <EnrolDriverContext.Provider value={driver}>
        <AddDevice dm={dm} fleetId="fl-a" capsSource={caps} online onAdded={onAdded} />
      </EnrolDriverContext.Provider>
    </AuthContext.Provider>,
  );
  return { ...ui, onAdded };
}

const settle = async (ms = 0) => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
};
const sec = () => within(screen.getByRole('region', { name: 'Add device' }));
const click = async (name: string | RegExp, wait = 0) => {
  fireEvent.click(sec().getByRole('button', { name }));
  await settle(wait);
};

function rig(o: EnrolPeerOptions = {}) {
  const peer = new EnrolPeer(o);
  const r = serialRig(peer);
  const driver = createUsbEnrolDriver({ makeTransport: () => r.bytes, consoleTryMs: 60, replyMs: 150, retryQuietMs: 5 });
  return { peer, r, driver };
}

beforeEach(() => setNav({ serial: {}, bluetooth: {} }));
afterEach(() => {
  setNav({});
  vi.restoreAllMocks();
});

describe('add device with the USB driver', () => {
  it('enrols a simulated device end to end, and shows it added only on the Backend\'s word', async () => {
    const { peer, r, driver } = rig();
    const b = backend();
    const { onAdded } = mount(b, driver);
    await click('Open an enrolment');
    await click('Connect over USB cable', 100);
    await settle(100);
    const bind = JSON.parse(calls(b, 'POST', '/enrolments/enr-1/bind')[0]!.body!);
    expect(bind).toMatchObject({ fleet_id: 'fl-a', binding_nonce: NONCE, connection: { transport: 'usb' }, device: { device_uid: SIM_DEVICE_ID, node_key: SIM_NODE_KEY, deployment_state: 'none', role: 'companion' } });
    const confirm = JSON.parse(calls(b, 'POST', '/enrolments/enr-1/confirm')[0]!.body!);
    expect(confirm.outcome).toBe('provisioned');
    expect(confirm.read_back).toMatch(/"usig":"A{86}=="\}$/);
    expect(peer.received.map((e) => e.op)).toEqual(['hello', 'deployment.get', 'deployment.provision']);
    expect(sec().getByText(/^Added: the Backend confirmed/)).toBeInTheDocument();
    expect(onAdded).toHaveBeenCalledTimes(1);
    expect(r.h.closeCalls()).toBe(1);
    expect(document.body.textContent).not.toContain(NONCE);
  });

  it('offers USB and never Bluetooth, and nothing when the browser has only Bluetooth', async () => {
    const { driver } = rig();
    const { unmount } = mount(backend(), driver);
    await click('Open an enrolment');
    expect(sec().getByRole('button', { name: 'Connect over USB cable' })).toBeInTheDocument();
    expect(sec().queryByRole('button', { name: /Bluetooth/ })).toBeNull();
    expect(sec().getByText(/This Reader does not use it for an enrolment/)).toBeInTheDocument();
    unmount();
    setNav({ bluetooth: {} });
    mount(backend(), driver);
    await click('Open an enrolment');
    expect(sec().queryByRole('button', { name: /Connect over/ })).toBeNull();
    expect(sec().getByText(/no connection to a device that this Reader can use for an enrolment/)).toBeInTheDocument();
  });

  it('a device that does not answer is "no answer": nothing is bound and nothing is added', async () => {
    const { r, driver } = rig({ hello: 'silent' });
    const b = backend();
    const { onAdded } = mount(b, driver);
    await click('Open an enrolment');
    await click('Connect over USB cable', 600);
    expect(sec().getByText(/The device did not answer/)).toBeInTheDocument();
    expect(calls(b, 'POST', '/enrolments/enr-1/bind')).toHaveLength(0);
    expect(sec().queryByText(/Added:/)).toBeNull();
    expect(onAdded).not.toHaveBeenCalled();
    expect(r.h.openCalls()).toBe(1);
  });

  it('a device that does not answer the provisioning is not added, and no confirmation is sent', async () => {
    const { driver } = rig({ provision: 'silent' });
    const b = backend();
    const { onAdded } = mount(b, driver);
    await click('Open an enrolment');
    await click('Connect over USB cable', 600);
    expect(sec().getByText(/did not answer the provisioning/)).toBeInTheDocument();
    expect(calls(b, 'POST', '/enrolments/enr-1/confirm')).toHaveLength(0);
    expect(onAdded).not.toHaveBeenCalled();
    expect(sec().queryByText(/Added:/)).toBeNull();
  });

  it("writes the Backend's steps before the provisioning, then confirms with the signed read-back", async () => {
    const { peer, driver } = rig();
    const b = backend(boundForSim(true));
    mount(b, driver);
    await click('Open an enrolment');
    await click('Connect over USB cable', 100);
    await settle(100);
    expect(peer.received.map((e) => e.op)).toEqual(['hello', 'deployment.get', 'config.apply', 'mqtt.profile.anchor', 'deployment.provision']);
    const confirm = calls(b, 'POST', '/enrolments/enr-1/confirm');
    expect(confirm).toHaveLength(1);
    expect(JSON.parse(confirm[0]!.body!)).toMatchObject({ outcome: 'provisioned' });
  });

  it("reports a refused setup step as the device's refusal, with no provisioning written", async () => {
    const { peer, driver } = rig({ setup: 'refuse-apply' });
    const b = backend(boundForSim(true));
    route(b, 'POST', '/enrolments/enr-1/confirm', json({ ...enrolmentCompleted, state: 'bound', device_refusal: 'bad_key', job: { ...enrolmentCompleted.job, state: 'dispatched', outcome: null } }, 200));
    mount(b, driver);
    await click('Open an enrolment');
    await click('Connect over USB cable', 100);
    await settle(100);
    expect(peer.received.map((e) => e.op)).toEqual(['hello', 'deployment.get', 'config.apply']);
    expect(JSON.parse(calls(b, 'POST', '/enrolments/enr-1/confirm')[0]!.body!)).toEqual({ outcome: 'refused', code: 'bad_key' });
    expect(sec().queryByText(/Added:/)).toBeNull();
  });

  it('reports a device refusal and keeps the enrolment open for a press', async () => {
    const { driver } = rig({ provision: 'refuse', refuseWith: 'bad_broker_roles' });
    const b = backend();
    route(b, 'POST', '/enrolments/enr-1/confirm', json({ ...enrolmentCompleted, state: 'bound', device_refusal: 'bad_broker_roles', job: { ...enrolmentCompleted.job, state: 'dispatched', outcome: null } }, 200));
    mount(b, driver);
    await click('Open an enrolment');
    await click('Connect over USB cable', 100);
    await settle(100);
    expect(JSON.parse(calls(b, 'POST', '/enrolments/enr-1/confirm')[0]!.body!)).toEqual({ outcome: 'refused', code: 'bad_broker_roles' });
    expect(sec().getByText(/refused the provisioning \(bad_broker_roles\)/)).toBeInTheDocument();
    expect(sec().queryByText(/Added:/)).toBeNull();
  });

  it('closes the cable when the page goes away', async () => {
    const { r, driver } = rig({ provision: 'silent' });
    const { unmount } = mount(backend(), driver);
    await click('Open an enrolment');
    await click('Connect over USB cable', 600);
    expect(r.h.closeCalls()).toBe(0);
    unmount();
    await settle(20);
    expect(r.h.closeCalls()).toBe(1);
  });
});
