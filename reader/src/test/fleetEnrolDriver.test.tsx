import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { createApiClient } from '../api/client';
import { deviceManagementFor, DM_BASE, type DmCapabilities } from '../api/deviceManagement';
import { AuthContext, type AuthValue } from '../auth/AuthContext';
import { AddDevice } from '../fleet/AddDevice';
import { EnrolDriverContext, SecretBox, type EnrolDriver } from '../fleet/enrol';
import { createUsbEnrolDriver } from '../device/enrolDriver';
import { serialRig } from '../device/rig.test-util';
import { EnrolPeer, SIM_DEVICE_ID, SIM_NODE_KEY, type EnrolPeerOptions } from '../device/sim/enrolPeer';
import capabilities from '../../../contracts/device-management/v1/fixtures/capabilities.json';
import enrolmentOpen from '../../../contracts/device-management/v1/fixtures/enrolment-open.json';
import enrolmentBound from '../../../contracts/device-management/v1/fixtures/enrolment-bound.json';
import enrolmentCompleted from '../../../contracts/device-management/v1/fixtures/enrolment-completed.json';
import { createBackend, json, sessionWith, type Backend } from './backend';
import { waitUntil } from './timing';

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

/** The schema reads of a build without Wi-Fi (the simulated device's default): every recorded page. */
const PLAIN_READS = Array<string>(5).fill('config.schema');

function mount(b: Backend, driver: EnrolDriver | null, secrets?: SecretBox) {
  const session = sessionWith({ fleet: 'available', admin: 'unavailable' } as never);
  const api = createApiClient({ fetchImpl: b.fetchMock as unknown as typeof fetch, initialCapabilities: session.capabilities });
  const value = { status: 'signedIn', session, devices: { status: 'idle' }, api, refreshSession: async () => null, loadDevices: async () => {} } as unknown as AuthValue;
  const dm = deviceManagementFor(api, b.fetchMock as unknown as typeof fetch);
  const caps = { ...(capabilities as unknown as DmCapabilities), caller: { user_id: 'u-owner-a', is_admin: false, owned_fleets: ['fl-a'] }, devices: [] } as DmCapabilities;
  const onAdded = vi.fn();
  const ui = render(
    <AuthContext.Provider value={value}>
      <EnrolDriverContext.Provider value={driver}>
        <AddDevice dm={dm} fleetId="fl-a" capsSource={caps} online onAdded={onAdded} secrets={secrets} />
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
const hasText = (re: RegExp) => sec().queryByText(re) !== null;
const hasButton = (name: string) => sec().queryByRole('button', { name }) !== null;
const added = () => hasText(/^Added: the Backend confirmed/);
const wifiForm = () => sec().queryByRole('group', { name: 'Wi-Fi for this device' });
const click = async (name: string | RegExp) => {
  fireEvent.click(sec().getByRole('button', { name }));
  await settle();
};

function rig(o: EnrolPeerOptions = {}) {
  const peer = new EnrolPeer(o);
  const r = serialRig(peer);
  // A silent device needs its window to run out, so it keeps the short one; a device that answers gets a ceiling a loaded
  // CI runner cannot miss (a prompt answer still finishes fast). The console try stays short unless the cable reads console lines.
  const silent = JSON.stringify(o).includes('silent');
  const consoleLine = (o.carriage ?? 'companion-frames') === 'console-line';
  const driver = createUsbEnrolDriver({
    makeTransport: () => r.bytes,
    consoleTryMs: !silent && consoleLine ? 1000 : 60,
    replyMs: silent ? 150 : 2000,
    retryQuietMs: 5,
  });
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
    await click('Connect over USB cable');
    await waitUntil('the Backend confirmed and the device shown as added', () => calls(b, 'POST', '/enrolments/enr-1/confirm').length > 0 && added());
    const bind = JSON.parse(calls(b, 'POST', '/enrolments/enr-1/bind')[0]!.body!);
    expect(bind).toMatchObject({ fleet_id: 'fl-a', binding_nonce: NONCE, connection: { transport: 'usb' }, device: { device_uid: SIM_DEVICE_ID, node_key: SIM_NODE_KEY, deployment_state: 'none', role: 'companion' } });
    const confirm = JSON.parse(calls(b, 'POST', '/enrolments/enr-1/confirm')[0]!.body!);
    expect(confirm.outcome).toBe('provisioned');
    expect(confirm.read_back).toMatch(/"usig":"A{86}=="\}$/);
    expect(peer.received.map((e) => e.op)).toEqual(['hello', 'deployment.get', ...PLAIN_READS, 'deployment.provision']);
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
    await click('Connect over USB cable');
    await waitUntil('the no-answer text', () => hasText(/The device did not answer/));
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
    await click('Connect over USB cable');
    await waitUntil('the provisioning no-answer text', () => hasText(/did not answer the provisioning/));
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
    await click('Connect over USB cable');
    await waitUntil('the confirmation sent', () => calls(b, 'POST', '/enrolments/enr-1/confirm').length > 0);
    expect(peer.received.map((e) => e.op)).toEqual(['hello', 'deployment.get', ...PLAIN_READS, 'config.apply', 'mqtt.profile.anchor', 'deployment.provision']);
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
    await click('Connect over USB cable');
    await waitUntil('the confirmation sent', () => calls(b, 'POST', '/enrolments/enr-1/confirm').length > 0);
    expect(peer.received.map((e) => e.op)).toEqual(['hello', 'deployment.get', ...PLAIN_READS, 'config.apply']);
    expect(JSON.parse(calls(b, 'POST', '/enrolments/enr-1/confirm')[0]!.body!)).toEqual({ outcome: 'refused', code: 'bad_key' });
    expect(sec().queryByText(/Added:/)).toBeNull();
  });

  it('reports a device refusal and keeps the enrolment open for a press', async () => {
    const { driver } = rig({ provision: 'refuse', refuseWith: 'bad_broker_roles' });
    const b = backend();
    route(b, 'POST', '/enrolments/enr-1/confirm', json({ ...enrolmentCompleted, state: 'bound', device_refusal: 'bad_broker_roles', job: { ...enrolmentCompleted.job, state: 'dispatched', outcome: null } }, 200));
    mount(b, driver);
    await click('Open an enrolment');
    await click('Connect over USB cable');
    await waitUntil('the confirmation sent', () => calls(b, 'POST', '/enrolments/enr-1/confirm').length > 0);
    expect(JSON.parse(calls(b, 'POST', '/enrolments/enr-1/confirm')[0]!.body!)).toEqual({ outcome: 'refused', code: 'bad_broker_roles' });
    await waitUntil('the refusal text', () => hasText(/refused the provisioning \(bad_broker_roles\)/));
    expect(sec().getByText(/refused the provisioning \(bad_broker_roles\)/)).toBeInTheDocument();
    expect(sec().queryByText(/Added:/)).toBeNull();
  });

  it('closes the cable when the page goes away', async () => {
    const { r, driver } = rig({ provision: 'silent' });
    const { unmount } = mount(backend(), driver);
    await click('Open an enrolment');
    await click('Connect over USB cable');
    await waitUntil('the provisioning no-answer text', () => hasText(/did not answer the provisioning/));
    expect(r.h.closeCalls()).toBe(0);
    unmount();
    await waitUntil('the cable closed', () => r.h.closeCalls() === 1);
    expect(r.h.closeCalls()).toBe(1);
  });
});

describe("add device: the person's Wi-Fi, for a board that has it", () => {
  const PWD = 'synthetic-wifi-secret-7f3a';
  const storageDump = () => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]);
  const type = (label: string, value: string) => fireEvent.change(sec().getByLabelText(label), { target: { value } });
  const nonReads = (peer: EnrolPeer) => peer.received.filter((e) => e.op !== 'config.schema');
  const consoleSpies = () => (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) => vi.spyOn(console, k).mockImplementation(() => {}));

  async function toWifi(o: EnrolPeerOptions, bound = boundForSim(true), box?: SecretBox) {
    const t = rig(o);
    const b = backend(bound);
    const m = mount(b, t.driver, box);
    await click('Open an enrolment');
    await click('Connect over USB cable');
    await waitUntil('the Wi-Fi form or the device added', () => wifiForm() !== null || added());
    return { ...t, b, ...m };
  }

  it('pauses after the hello with the Wi-Fi fields, binds nothing until a press, then writes the Wi-Fi first', async () => {
    const spies = consoleSpies();
    const box = new SecretBox();
    const { peer, b, container } = await toWifi({ schema: 'wifi-companion' }, boundForSim(true), box);
    expect(wifiForm()).not.toBeNull();
    expect(calls(b, 'POST', '/enrolments/enr-1/bind')).toHaveLength(0);
    expect(nonReads(peer).map((e) => e.op)).toEqual(['hello', 'deployment.get']);
    type('Network name', 'synthetic-net');
    type('Password', PWD);
    type('Priority (optional)', '4');
    await click('Continue with this Wi-Fi');
    await waitUntil('the device added', added);
    expect(nonReads(peer).map((e) => e.op)).toEqual(['hello', 'deployment.get', 'config.apply', 'config.apply', 'mqtt.profile.anchor', 'deployment.provision']);
    expect(nonReads(peer)[2]?.args).toEqual({ set: { 'wifi.profile.0.ssid': 'synthetic-net', 'wifi.profile.0.pwd': PWD, 'wifi.profile.0.priority': 4 } });
    expect(sec().getByText(/^Added: the Backend confirmed/)).toBeInTheDocument();
    // The password went to the device only: not the Backend, the page, the URL, storage or the console.
    for (const c of b.calls) expect(`${c.path} ${c.body ?? ''}`).not.toContain(PWD);
    for (const text of [container.innerHTML, document.body.textContent ?? '', location.href, storageDump(), spies.map((sp) => JSON.stringify(sp.mock.calls)).join('')]) expect(text).not.toContain(PWD);
    for (const sp of spies) expect(sp).not.toHaveBeenCalled();
    expect(box.empty).toBe(true);
  });

  it('empties the password field on the press, before the device is written', async () => {
    const box = new SecretBox();
    const { b } = await toWifi({ schema: 'wifi-repeater' }, boundForSim(true), box);
    let fieldsAtBind: string[] | null = null;
    route(b, 'POST', '/enrolments/enr-1/bind', () => {
      fieldsAtBind = [...document.querySelectorAll('input')].map((i) => i.value);
      expect(box.wifi?.pwd).toBe(PWD);
      return new Response(JSON.stringify(boundForSim(true)), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    type('Network name', 'synthetic-net');
    type('Password', PWD);
    const field = sec().getByLabelText('Password') as HTMLInputElement;
    expect(field.type).toBe('password');
    expect(field.getAttribute('value')).toBeNull();
    fireEvent.click(sec().getByRole('button', { name: 'Continue with this Wi-Fi' }));
    expect(field.value).toBe('');
    await waitUntil('the bind called and the device added', () => fieldsAtBind !== null && added());
    expect(fieldsAtBind).not.toBeNull();
    expect(fieldsAtBind!).not.toContain(PWD);
    expect(document.body.innerHTML).not.toContain(PWD);
  });

  it('keeps the password out of every error text when the device step fails after it', async () => {
    const spies = consoleSpies();
    const { container } = await toWifi({ schema: 'wifi-companion', setup: 'silent' });
    type('Network name', 'synthetic-net');
    type('Password', PWD);
    await click('Continue with this Wi-Fi');
    await waitUntil('the device step failure text', () => hasText(/The device step failed/));
    expect(sec().getByText(/The device step failed: The device did not answer Wi-Fi profile 0/)).toBeInTheDocument();
    expect(container.innerHTML).not.toContain(PWD);
    for (const sp of spies) expect(JSON.stringify(sp.mock.calls)).not.toContain(PWD);
  });

  it("checks the lengths against the board's limits, with no typed value in the message", async () => {
    await toWifi({ schema: 'wifi-companion' });
    const long = 'p'.repeat(64);
    type('Network name', 'synthetic-net');
    type('Password', long);
    expect(sec().getByRole('alert')).toHaveTextContent('The password is at most 63 bytes.');
    expect(sec().getByRole('button', { name: 'Continue with this Wi-Fi' })).toBeDisabled();
    expect(document.body.innerHTML).not.toContain(long);
    type('Password', 'p'.repeat(63));
    expect(sec().getByRole('button', { name: 'Continue with this Wi-Fi' })).toBeEnabled();
    type('Network name', 'n'.repeat(33));
    expect(sec().getByRole('alert')).toHaveTextContent('The network name is 1 to 32 bytes');
    expect(sec().getByRole('button', { name: 'Continue with this Wi-Fi' })).toBeDisabled();
    type('Network name', 'synthetic-net');
    type('Priority (optional)', '256');
    expect(sec().getByRole('alert')).toHaveTextContent('The priority is a whole number from 0 to 255');
    expect(sec().getByRole('button', { name: 'Continue with this Wi-Fi' })).toBeDisabled();
  });

  it('"Continue without Wi-Fi" writes no Wi-Fi', async () => {
    const { peer } = await toWifi({ schema: 'wifi-companion' });
    type('Network name', 'synthetic-net');
    await click('Continue without Wi-Fi');
    await waitUntil('the device added', added);
    expect(nonReads(peer).map((e) => e.op)).toEqual(['hello', 'deployment.get', 'config.apply', 'mqtt.profile.anchor', 'deployment.provision']);
    expect([...peer.settings.keys()].some((k) => k.startsWith('wifi.'))).toBe(false);
    expect(sec().getByText(/^Added: the Backend confirmed/)).toBeInTheDocument();
  });

  for (const schema of ['plain', 'plain-room'] as const) {
    it(`a board without Wi-Fi is not asked, and no Wi-Fi key is written (${schema})`, async () => {
      const { peer, b } = await toWifi({ schema });
      expect(sec().queryByText(/Wi-Fi for this device/)).toBeNull();
      expect(sec().queryByLabelText('Password')).toBeNull();
      expect(calls(b, 'POST', '/enrolments/enr-1/bind')).toHaveLength(1);
      expect([...peer.settings.keys()].some((k) => k.startsWith('wifi.'))).toBe(false);
      expect(sec().getByText(/^Added: the Backend confirmed/)).toBeInTheDocument();
    });
  }

  it('a board that refuses to list its settings is not asked, says so, and the enrolment goes on', async () => {
    const { peer } = await toWifi({ schema: 'refuse' });
    expect(wifiForm()).toBeNull();
    expect(sec().getByText(/did not say which settings it has \(The device did not accept the request to list its settings \(locked\)\.\), so no Wi-Fi is asked for/)).toBeInTheDocument();
    expect(nonReads(peer).map((e) => e.op)).toEqual(['hello', 'deployment.get', 'config.apply', 'mqtt.profile.anchor', 'deployment.provision']);
    expect(sec().getByText(/^Added: the Backend confirmed/)).toBeInTheDocument();
  });

  it('empties the Wi-Fi when the write ends, and on "Write again" asks for it again before writing it', async () => {
    const box = new SecretBox();
    const { peer, b, unmount } = await toWifi({ schema: 'wifi-companion', provision: 'refuse', refuseWith: 'bad_broker_roles' }, boundForSim(false), box);
    route(b, 'POST', '/enrolments/enr-1/confirm', json({ ...enrolmentCompleted, state: 'bound', device_refusal: 'bad_broker_roles', job: { ...enrolmentCompleted.job, state: 'dispatched', outcome: null } }, 200));
    type('Network name', 'synthetic-net');
    type('Password', PWD);
    await click('Continue with this Wi-Fi');
    await waitUntil('the refusal text', () => hasText(/refused the provisioning \(bad_broker_roles\)/));
    expect(sec().getByText(/refused the provisioning \(bad_broker_roles\)/)).toBeInTheDocument();
    // Held only until the write: nothing of the Wi-Fi stays in the box once provision has returned.
    expect(box.wifi).toBeNull();
    await click('Write again');
    await waitUntil('the Wi-Fi form asked for again', () => wifiForm() !== null && !hasText(/refused the provisioning/));
    // The board has Wi-Fi, so the form is shown again and nothing is written until the person continues.
    expect(nonReads(peer).filter((e) => e.op === 'config.apply')).toHaveLength(1);
    expect((sec().getByLabelText('Password') as HTMLInputElement).value).toBe('');
    type('Network name', 'synthetic-net');
    type('Password', PWD);
    await click('Continue with this Wi-Fi');
    await waitUntil('the second write ended', () => nonReads(peer).filter((e) => e.op === 'config.apply').length === 2 && hasText(/refused the provisioning/));
    expect(box.wifi).toBeNull();
    // Already bound: the second write is not a second bind.
    expect(calls(b, 'POST', '/enrolments/enr-1/bind')).toHaveLength(1);
    expect(nonReads(peer).filter((e) => e.op === 'config.apply').map((e) => Object.keys((e.args as { set: object }).set))).toEqual([
      ['wifi.profile.0.ssid', 'wifi.profile.0.pwd'],
      ['wifi.profile.0.ssid', 'wifi.profile.0.pwd'],
    ]);
    unmount();
    expect(box.empty).toBe(true);
  });
});

describe('add device: how the device reaches the broker, checked before the bind', () => {
  const BROKER_CAPS = ['hello', 'status.get', 'deployment.get', 'deployment.provision', 'mqtt.profile.anchor'];
  const SECRET = 'synthetic-wifi-secret';
  const wifiRig = (connectivity: NonNullable<EnrolPeerOptions['connectivity']>, o: EnrolPeerOptions = {}) => rig({ schema: 'wifi-companion', capabilities: BROKER_CAPS, connectivity, ...o });
  const applies = (peer: EnrolPeer) => peer.received.filter((e) => e.op === 'config.apply');
  const bindCalls = (b: Backend) => calls(b, 'POST', '/enrolments/enr-1/bind');

  it('a Bluetooth-mode device: switches to Wi-Fi with its network, restarts, and the same enrolment goes on to bind after Connect again', async () => {
    const { peer, driver } = wifiRig({ mode: 'ble', wifiEnabled: false, wifiProfileSet: false });
    const b = backend();
    const { onAdded } = mount(b, driver);
    await click('Open an enrolment');
    await click('Connect over USB cable');
    await waitUntil('the Bluetooth-mode choice', () => hasText(/This device is set to Bluetooth/));
    expect(sec().getByText(/This device is set to Bluetooth, so it will not reach the broker/)).toBeInTheDocument();
    expect(bindCalls(b)).toHaveLength(0);
    fireEvent.change(sec().getByLabelText('Network name'), { target: { value: 'synthetic-net' } });
    fireEvent.change(sec().getByLabelText('Password'), { target: { value: SECRET } });
    await click('Switch to Wi-Fi and restart');
    await waitUntil('the restart text', () => hasText(/is restarting/));
    expect(applies(peer)).toHaveLength(1);
    expect(applies(peer)[0]!.args).toEqual({ set: { 'connectivity.mode': 'wifi', 'wifi.enabled': true, 'wifi.profile.0.ssid': 'synthetic-net', 'wifi.profile.0.pwd': SECRET } });
    expect(peer.restarts).toBe(1);
    // restarting: the connection is closed, the enrolment is open and nothing is bound or created again
    expect(sec().getByText(/is restarting/)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain(SECRET);
    expect(bindCalls(b)).toHaveLength(0);
    expect(calls(b, 'POST', '/fleets/fl-a/enrolments')).toHaveLength(1);
    await click('Connect again');
    await waitUntil('the second connection read the connectivity and showed the form', () => peer.received.filter((e) => e.op === 'config.get').length === 2 && wifiForm() !== null);
    // the device now says Wi-Fi with a network: it goes straight on, with no new enrolment
    await click('Continue without Wi-Fi');
    await waitUntil('the device added', added);
    expect(calls(b, 'POST', '/fleets/fl-a/enrolments')).toHaveLength(1);
    expect(bindCalls(b)).toHaveLength(1);
    expect(JSON.parse(bindCalls(b)[0]!.body!)).toMatchObject({ binding_nonce: NONCE, fleet_id: 'fl-a' });
    expect(sec().getByText(/^Added: the Backend confirmed/)).toBeInTheDocument();
    expect(onAdded).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).not.toContain(SECRET);
    expect(peer.received.filter((e) => e.op === 'config.get')).toHaveLength(2);
  });

  it('a Bluetooth-mode device with no network entered: the switch writes only the mode and Wi-Fi on', async () => {
    const { peer, driver } = wifiRig({ mode: 'ble', wifiProfileSet: false });
    mount(backend(), driver);
    await click('Open an enrolment');
    await click('Connect over USB cable');
    await waitUntil('the Bluetooth-mode choice', () => hasButton('Switch to Wi-Fi and restart'));
    await click('Switch to Wi-Fi and restart');
    await waitUntil('the switch written', () => applies(peer).length === 1);
    expect(applies(peer)[0]!.args).toEqual({ set: { 'connectivity.mode': 'wifi', 'wifi.enabled': true } });
  });

  it('"Go on with Bluetooth" binds the device as it is, and says it will not reach the broker', async () => {
    const { peer, driver } = wifiRig({ mode: 'ble', wifiEnabled: false, wifiProfileSet: false });
    const b = backend();
    mount(b, driver);
    await click('Open an enrolment');
    await click('Connect over USB cable');
    await waitUntil('the Bluetooth-mode choice', () => hasButton('Go on with Bluetooth'));
    await click('Go on with Bluetooth');
    await waitUntil('the device added', added);
    expect(bindCalls(b)).toHaveLength(1);
    expect(applies(peer)).toHaveLength(0);
    expect(sec().getByText(/^Added: the Backend confirmed/)).toBeInTheDocument();
    expect(sec().getByText(/set to Bluetooth, so it will not reach the broker until its Wi-Fi is set by a signed change/)).toBeInTheDocument();
  });

  it('Wi-Fi mode with no network set and none entered: warns, and goes on only when told to', async () => {
    const { driver } = wifiRig({ mode: 'wifi', wifiEnabled: true, wifiProfileSet: false });
    const b = backend();
    mount(b, driver);
    await click('Open an enrolment');
    await click('Connect over USB cable');
    await waitUntil('the Continue button', () => hasButton('Continue without Wi-Fi'));
    await click('Continue without Wi-Fi');
    expect(sec().getByText(/No Wi-Fi network is set on this device, and none is entered/)).toBeInTheDocument();
    expect(bindCalls(b)).toHaveLength(0);
    await click('Go back and enter a network');
    expect(sec().queryByText(/No Wi-Fi network is set/)).toBeNull();
    expect(bindCalls(b)).toHaveLength(0);
    await click('Continue without Wi-Fi');
    await click('Go on anyway');
    await waitUntil('the device added', added);
    expect(bindCalls(b)).toHaveLength(1);
    expect(sec().getByText(/^Added: the Backend confirmed/)).toBeInTheDocument();
  });

  it('Wi-Fi mode with no network set but one entered: no warning, the network is written', async () => {
    const { peer, driver } = wifiRig({ mode: 'wifi', wifiEnabled: true, wifiProfileSet: false });
    const b = backend();
    mount(b, driver);
    await click('Open an enrolment');
    await click('Connect over USB cable');
    await waitUntil('the network fields', () => sec().queryByLabelText('Network name') !== null);
    fireEvent.change(sec().getByLabelText('Network name'), { target: { value: 'synthetic-net' } });
    fireEvent.change(sec().getByLabelText('Password'), { target: { value: SECRET } });
    await click('Continue with this Wi-Fi');
    await waitUntil('the device added', added);
    expect(bindCalls(b)).toHaveLength(1);
    expect(peer.settings.get('wifi.profile.0.ssid')).toBe('synthetic-net');
    expect(document.body.textContent).not.toContain(SECRET);
  });

  it('Wi-Fi mode with a network set, and a board with no switch: straight on as before, no warning', async () => {
    for (const connectivity of [{ mode: 'wifi' as const, wifiEnabled: true, wifiProfileSet: true }, { mode: null, wifiProfileSet: false }]) {
      const { peer, driver } = wifiRig(connectivity);
      const b = backend();
      const { unmount } = mount(b, driver);
      await click('Open an enrolment');
      await click('Connect over USB cable');
      await waitUntil('the Continue button', () => hasButton('Continue without Wi-Fi'));
      await click('Continue without Wi-Fi');
      await waitUntil('the device added', added);
      expect(sec().queryByText(/No Wi-Fi network is set/)).toBeNull();
      expect(bindCalls(b)).toHaveLength(1);
      expect(applies(peer)).toHaveLength(0);
      expect(sec().getByText(/^Added: the Backend confirmed/)).toBeInTheDocument();
      unmount();
    }
  });

  it('a refused switch leaves the Wi-Fi fields and the password emptied, the enrolment unbound, and offers the choice again', async () => {
    const { driver } = wifiRig({ mode: 'ble', wifiProfileSet: false }, { setup: 'refuse-apply' });
    const b = backend();
    mount(b, driver);
    await click('Open an enrolment');
    await click('Connect over USB cable');
    await waitUntil('the Bluetooth-mode choice', () => hasButton('Switch to Wi-Fi and restart'));
    fireEvent.change(sec().getByLabelText('Network name'), { target: { value: 'synthetic-net' } });
    fireEvent.change(sec().getByLabelText('Password'), { target: { value: SECRET } });
    await click('Switch to Wi-Fi and restart');
    await waitUntil('the switch failure text', () => hasText(/The switch failed/));
    expect(sec().getByText(/The switch failed/)).toBeInTheDocument();
    expect((sec().getByLabelText('Password') as HTMLInputElement).value).toBe('');
    expect((sec().getByLabelText('Network name') as HTMLInputElement).value).toBe('');
    expect(document.body.textContent).not.toContain(SECRET);
    expect(sec().getByRole('button', { name: 'Go on with Bluetooth' })).toBeInTheDocument();
    expect(bindCalls(b)).toHaveLength(0);
  });

  it('a Bluetooth-mode device whose schema lists no Wi-Fi fields is still offered the choice, with no network to enter', async () => {
    const { peer, driver } = wifiRig({ mode: 'ble', wifiProfileSet: false }, { schema: 'plain' });
    mount(backend(), driver);
    await click('Open an enrolment');
    await click('Connect over USB cable');
    await waitUntil('the Bluetooth-mode choice', () => hasText(/This device is set to Bluetooth/));
    expect(sec().getByText(/This device is set to Bluetooth/)).toBeInTheDocument();
    expect(sec().queryByLabelText('Network name')).toBeNull();
    await click('Switch to Wi-Fi and restart');
    await waitUntil('the switch written', () => applies(peer).length === 1);
    expect(applies(peer)[0]!.args).toEqual({ set: { 'connectivity.mode': 'wifi', 'wifi.enabled': true } });
  });

  it('a board that cannot answer the read leaves a note, and the enrolment goes on as before', async () => {
    const { driver } = wifiRig({ mode: 'ble', get: 'refuse' });
    const b = backend();
    mount(b, driver);
    await click('Open an enrolment');
    await click('Connect over USB cable');
    await waitUntil('the no-read note', () => hasText(/did not say how it connects/));
    expect(sec().getByText(/did not say how it connects/)).toBeInTheDocument();
    expect(sec().queryByRole('button', { name: 'Go on with Bluetooth' })).toBeNull();
    await click('Continue without Wi-Fi');
    await waitUntil('the device added', added);
    expect(bindCalls(b)).toHaveLength(1);
  });

  it('a device with no broker (no anchor capability) is not asked how it connects', async () => {
    const { peer, driver } = rig({ schema: 'wifi-companion', connectivity: { mode: 'ble' } });
    const b = backend();
    mount(b, driver);
    await click('Open an enrolment');
    await click('Connect over USB cable');
    await waitUntil('the Wi-Fi form or the device added', () => wifiForm() !== null || added());
    expect(peer.received.some((e) => e.op === 'config.get')).toBe(false);
    expect(sec().queryByText(/set to Bluetooth/)).toBeNull();
  });
});

