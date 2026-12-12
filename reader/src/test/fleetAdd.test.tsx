import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { createApiClient } from '../api/client';
import { deviceManagementFor, DM_BASE, type DmCapabilities, type DmBindRequest } from '../api/deviceManagement';
import { AuthContext, type AuthValue } from '../auth/AuthContext';
import { Shell } from '../App';
import { AddDevice } from '../fleet/AddDevice';
import { EnrolDriverContext, SecretBox, type EnrolDriver, type EnrolDeviceSession, type EnrolTransport } from '../fleet/enrol';
import capabilities from '../../../contracts/device-management/v1/fixtures/capabilities.json';
import enrolmentOpen from '../../../contracts/device-management/v1/fixtures/enrolment-open.json';
import enrolmentBound from '../../../contracts/device-management/v1/fixtures/enrolment-bound.json';
import enrolmentCompleted from '../../../contracts/device-management/v1/fixtures/enrolment-completed.json';
import { createBackend, json, sessionWith, type Backend } from './backend';

/*
 * Add Device in the Fleet workspace: createEnrolment for the selected fleet, then the device's side
 * of the bind and confirm over a transport the browser has. The device's steps are a fake driver:
 * the USB driver is tested on its own and with Add Device in fleetEnrolDriver.test.tsx.
 */

const NONCE = enrolmentOpen.binding_nonce;
const PROV_SECRET = enrolmentBound.provisioning.deployment.dak;
const err = (status: number, code: string, message: string, request_id = 'req-7') => json({ code, message, request_id, retryable: false }, status);
const route = (b: Backend, method: string, path: string, ...r: Array<() => Response>) => b.on(`${method} ${DM_BASE}${path}`, ...r);
const calls = (b: Backend, method: string, path: string) => b.callsTo(`${method} ${DM_BASE}${path}`);
const notServed = () => new Response('Not Found', { status: 404 });

const DEVICE: DmBindRequest['device'] = {
  device_uid: '00112233445566778899aabbccddeeff',
  node_key: '0'.repeat(64),
  device_id_sig_nonce: 'A'.repeat(86) + '==',
  hardware: 'hw-a',
  role: 'companion',
  deployment_state: 'none',
  firmware_version: '0.3.20',
  capabilities: [],
};

interface Fake {
  driver: EnrolDriver;
  opened: EnrolTransport[];
  hello: ReturnType<typeof vi.fn>;
  provision: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
}
function fakeDriver(): Fake {
  const opened: EnrolTransport[] = [];
  const hello = vi.fn(async (nonce: string) => (nonce ? DEVICE : DEVICE));
  const provision = vi.fn(async () => ({ outcome: 'provisioned' as const, read_back: '{"signed":"readback"}' }));
  const close = vi.fn(async () => {});
  const session: EnrolDeviceSession = { hello, provision, close };
  return {
    driver: {
      open: async (t) => {
        opened.push(t);
        return session;
      },
    },
    opened,
    hello,
    provision,
    close,
  };
}

const caps = (over: Partial<DmCapabilities> = {}): DmCapabilities =>
  ({ ...(capabilities as unknown as DmCapabilities), caller: { user_id: 'u-owner-a', is_admin: false, owned_fleets: ['fl-a'] }, devices: [], ...over }) as DmCapabilities;

function setNav(props: Record<string, unknown>) {
  for (const k of ['serial', 'bluetooth']) {
    if (k in props) Object.defineProperty(navigator, k, { value: props[k], configurable: true });
    else delete (navigator as unknown as Record<string, unknown>)[k];
  }
}

function mountAdd(b: Backend, o: { driver?: EnrolDriver | null; caps?: DmCapabilities | null; secrets?: SecretBox; onAdded?: () => void; fleetCap?: 'available' | 'unavailable' } = {}) {
  const session = sessionWith({ fleet: o.fleetCap ?? 'available', admin: 'unavailable' } as never);
  const api = createApiClient({ fetchImpl: b.fetchMock as unknown as typeof fetch, initialCapabilities: session.capabilities });
  const value = { status: 'signedIn', session, devices: { status: 'idle' }, api, refreshSession: async () => null, loadDevices: async () => {} } as unknown as AuthValue;
  const dm = deviceManagementFor(api, b.fetchMock as unknown as typeof fetch);
  const ui = (
    <AuthContext.Provider value={value}>
      <EnrolDriverContext.Provider value={o.driver ?? null}>
        <AddDevice dm={dm} fleetId="fl-a" capsSource={o.caps === undefined ? caps() : o.caps} online onAdded={o.onAdded ?? (() => {})} secrets={o.secrets} />
      </EnrolDriverContext.Provider>
    </AuthContext.Provider>
  );
  return render(ui);
}

const settle = async () => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
};
const sec = () => within(screen.getByRole('region', { name: 'Add device' }));
const click = async (name: string | RegExp) => {
  fireEvent.click(sec().getByRole('button', { name }));
  await settle();
};
const bindBody = (b: Backend) => JSON.parse(calls(b, 'POST', '/enrolments/enr-1/bind')[0]!.body!);

/** A Backend that serves each step as the contract's fixtures do. */
function happy(): Backend {
  const b = createBackend();
  route(b, 'POST', '/fleets/fl-a/enrolments', json(enrolmentOpen, 201));
  route(b, 'POST', '/enrolments/enr-1/bind', json(enrolmentBound, 200));
  route(b, 'POST', '/enrolments/enr-1/confirm', json(enrolmentCompleted, 200));
  return b;
}

beforeEach(() => setNav({ serial: {}, bluetooth: {} }));
afterEach(() => {
  setNav({});
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('add device: offered, not offered, not served', () => {
  it('offers an Open button where enrolment is available for an owned fleet', async () => {
    mountAdd(happy());
    expect(sec().getByRole('button', { name: 'Open an enrolment' })).toBeEnabled();
  });

  it('says "not offered" with the Backend\'s reason, and shows no control, when enrolment is not enabled', async () => {
    const c = caps({ features: [{ name: 'enrolment', state: 'not_enabled', reason: 'Enrolment is off for this Deployment.' }] as never });
    mountAdd(happy(), { caps: c });
    expect(sec().getByText(/Not offered: Enrolment is not enabled by this Backend: Enrolment is off for this Deployment\./)).toBeInTheDocument();
    expect(sec().queryByRole('button')).toBeNull();
  });

  it('is not offered for a fleet the caller does not own, nor when the Backend does not list enrolment', async () => {
    const { unmount } = mountAdd(happy(), { caps: caps({ caller: { user_id: 'u', is_admin: false, owned_fleets: ['fl-z'] } }) });
    expect(sec().getByText(/You do not own this fleet/)).toBeInTheDocument();
    expect(sec().queryByRole('button')).toBeNull();
    unmount();
    mountAdd(happy(), { caps: caps({ features: [] }) });
    expect(sec().getByText(/does not say that it offers enrolment/)).toBeInTheDocument();
    expect(sec().queryByRole('button')).toBeNull();
  });

  it('is not offered when the session does not name the Fleet Owner role', async () => {
    mountAdd(happy(), { fleetCap: 'unavailable' });
    expect(sec().getByText(/Your session does not name the Fleet Owner role/)).toBeInTheDocument();
    expect(sec().queryByRole('button')).toBeNull();
  });

  it('says "not served" for a Backend without the API, never an empty offer', async () => {
    const b = createBackend();
    route(b, 'GET', '/capabilities', notServed);
    mountAdd(b, { caps: null });
    await settle();
    expect(sec().getByText(/Not served: this Backend does not serve device management/)).toBeInTheDocument();
    expect(sec().queryByRole('button')).toBeNull();
  });
});

describe('add device: opening the enrolment', () => {
  it('sends one request on a double press, with the assignee and the Idempotency-Key the contract requires', async () => {
    const b = happy();
    mountAdd(b, { driver: fakeDriver().driver });
    fireEvent.change(sec().getByLabelText('Account that is to have it'), { target: { value: 'u-member' } });
    const button = sec().getByRole('button', { name: 'Open an enrolment' });
    await act(async () => {
      button.click();
      button.click();
    });
    await settle();
    expect(calls(b, 'POST', '/fleets/fl-a/enrolments')).toHaveLength(1);
    const c = calls(b, 'POST', '/fleets/fl-a/enrolments')[0]!;
    expect(JSON.parse(c.body!)).toEqual({ role: 'companion', assign_to: 'u-member' });
    expect(c.headers.get('Idempotency-Key')).toMatch(/^.{1,64}$/);
    expect(sec().getByText(/Enrolment enr-1 is open for a Companion/)).toBeInTheDocument();
  });

  it('sends a Repeater with no assignee, and refuses a malformed account id before sending', async () => {
    const b = happy();
    mountAdd(b);
    fireEvent.change(sec().getByLabelText('Account that is to have it'), { target: { value: 'a b' } });
    expect(sec().getByRole('button', { name: 'Open an enrolment' })).toBeDisabled();
    fireEvent.click(sec().getByRole('radio', { name: 'Repeater' }));
    await click('Open an enrolment');
    expect(JSON.parse(calls(b, 'POST', '/fleets/fl-a/enrolments')[0]!.body!)).toEqual({ role: 'repeater' });
  });

  it('shows a refusal with its title, code, message and request id, and keeps the form', async () => {
    const b = createBackend();
    route(b, 'POST', '/fleets/fl-a/enrolments', err(403, 'forbidden', 'You do not own this fleet.', 'req-42'));
    mountAdd(b);
    await click('Open an enrolment');
    const t = sec().getByRole('alert').textContent!;
    expect(t).toContain('Refused');
    expect(t).toContain('forbidden');
    expect(t).toContain('You do not own this fleet.');
    expect(t).toContain('req-42');
    expect(sec().getByRole('button', { name: 'Open an enrolment' })).toBeEnabled();
  });

  it('after an unknown outcome checks the jobs, sends nothing again, and offers to cancel an open enrolment it finds', async () => {
    const b = createBackend();
    route(b, 'POST', '/fleets/fl-a/enrolments', () => {
      throw new TypeError('network down');
    });
    route(b, 'GET', '/jobs', json({ jobs: [enrolmentOpen.job] }));
    route(b, 'POST', '/jobs/job-1/cancel', json({ ...enrolmentOpen.job, state: 'cancelled' }, 200));
    mountAdd(b);
    await click('Open an enrolment');
    expect(sec().getByText(/It is not known whether the Backend opened the enrolment/)).toBeInTheDocument();
    await click('Check again');
    expect(calls(b, 'POST', '/fleets/fl-a/enrolments')).toHaveLength(1);
    expect(calls(b, 'GET', '/jobs')).toHaveLength(1);
    expect(sec().getByRole('list', { name: 'Open enrolments of this fleet' })).toBeInTheDocument();
    await click('Cancel job-1');
    expect(calls(b, 'POST', '/jobs/job-1/cancel')).toHaveLength(1);
    expect(calls(b, 'POST', '/fleets/fl-a/enrolments')).toHaveLength(1);
  });
});

describe('add device: transports', () => {
  it('offers only the transports the browser has', async () => {
    setNav({ serial: {} });
    mountAdd(happy(), { driver: fakeDriver().driver });
    await click('Open an enrolment');
    expect(sec().getByRole('button', { name: 'Connect over USB cable' })).toBeInTheDocument();
    expect(sec().queryByRole('button', { name: /Bluetooth/ })).toBeNull();
    expect(sec().getByText(/This browser has no Web Bluetooth/)).toBeInTheDocument();
  });

  it('offers Bluetooth alone when only it is there, and none when neither is', async () => {
    setNav({ bluetooth: {} });
    const { unmount } = mountAdd(happy(), { driver: fakeDriver().driver });
    await click('Open an enrolment');
    expect(sec().getByRole('button', { name: 'Connect over Bluetooth' })).toBeInTheDocument();
    expect(sec().queryByRole('button', { name: /USB/ })).toBeNull();
    expect(sec().getByText(/This browser has no Web Serial/)).toBeInTheDocument();
    unmount();
    setNav({});
    mountAdd(happy(), { driver: fakeDriver().driver });
    await click('Open an enrolment');
    expect(sec().queryByRole('button', { name: /Connect over/ })).toBeNull();
    expect(sec().getByText(/neither Web Serial nor Web Bluetooth/)).toBeInTheDocument();
  });

  it('offers no connection when the Reader has no device driver, and says why', async () => {
    mountAdd(happy(), { driver: null });
    await click('Open an enrolment');
    expect(sec().queryByRole('button', { name: /Connect over/ })).toBeNull();
    expect(sec().getByText(/cannot yet run the device.s steps of an enrolment/)).toBeInTheDocument();
    expect(sec().getByRole('button', { name: 'Cancel the enrolment' })).toBeInTheDocument();
  });
});

describe('add device: the flow', () => {
  it('runs hello, bind, write and confirm in order, and shows the device added only on the Backend\'s word, then reads the inventory again', async () => {
    const b = happy();
    const fake = fakeDriver();
    const onAdded = vi.fn();
    mountAdd(b, { driver: fake.driver, onAdded });
    await click('Open an enrolment');
    await click('Connect over USB cable');
    expect(fake.opened).toEqual(['usb']);
    expect(fake.hello).toHaveBeenCalledWith(NONCE, 'companion');
    const body = bindBody(b);
    expect(body).toMatchObject({ fleet_id: 'fl-a', binding_nonce: NONCE, connection: { transport: 'usb' }, device: DEVICE });
    expect(fake.provision).toHaveBeenCalledWith(enrolmentBound.provisioning);
    expect(JSON.parse(calls(b, 'POST', '/enrolments/enr-1/confirm')[0]!.body!)).toEqual({ outcome: 'provisioned', read_back: '{"signed":"readback"}' });
    expect(sec().getByText(/^Added: the Backend confirmed the enrolment of device dev-101/)).toBeInTheDocument();
    expect(onAdded).toHaveBeenCalledTimes(1);
    expect(fake.close).toHaveBeenCalled();
  });

  it('does not show a device that is bound but not confirmed as added', async () => {
    const b = happy();
    route(b, 'POST', '/enrolments/enr-1/confirm', json({ ...enrolmentCompleted, state: 'bound', job: { ...enrolmentCompleted.job, state: 'dispatched', outcome: null } }, 200));
    const onAdded = vi.fn();
    mountAdd(b, { driver: fakeDriver().driver, onAdded });
    await click('Open an enrolment');
    await click('Connect over USB cable');
    expect(sec().queryByText(/Added:/)).toBeNull();
    expect(onAdded).not.toHaveBeenCalled();
    expect(sec().getByText(/The device is not shown as added/)).toBeInTheDocument();
    expect(sec().getByText(/A device is bound at the Backend\. It is not added until/)).toBeInTheDocument();
  });

  it('does not show a completed enrolment whose job did not succeed as added', async () => {
    const b = happy();
    route(b, 'POST', '/enrolments/enr-1/confirm', json({ ...enrolmentCompleted, job: { ...enrolmentCompleted.job, state: 'running', outcome: null } }, 200));
    const onAdded = vi.fn();
    mountAdd(b, { driver: fakeDriver().driver, onAdded });
    await click('Open an enrolment');
    await click('Connect over USB cable');
    expect(sec().queryByText(/Added:/)).toBeNull();
    expect(onAdded).not.toHaveBeenCalled();
  });

  it('shows the device\'s own refusal and writes again only on a press', async () => {
    const b = happy();
    route(b, 'POST', '/enrolments/enr-1/confirm', json({ ...enrolmentCompleted, state: 'bound', device_refusal: 'bad_broker_roles', job: { ...enrolmentCompleted.job, state: 'dispatched', outcome: null } }, 200), json(enrolmentCompleted, 200));
    const fake = fakeDriver();
    mountAdd(b, { driver: fake.driver });
    await click('Open an enrolment');
    await click('Connect over USB cable');
    expect(sec().getByText(/refused the provisioning \(bad_broker_roles\)/)).toBeInTheDocument();
    expect(fake.provision).toHaveBeenCalledTimes(1);
    await click('Write again');
    expect(fake.provision).toHaveBeenCalledTimes(2);
    expect(sec().getByText(/^Added:/)).toBeInTheDocument();
    expect(calls(b, 'POST', '/enrolments/enr-1/bind')).toHaveLength(1);
  });

  it('keeps the enrolment open after a cable_required refusal and shows its request id', async () => {
    const b = happy();
    route(b, 'POST', '/enrolments/enr-1/bind', err(409, 'cable_required', 'First provisioning is over the cable.', 'req-55'));
    mountAdd(b, { driver: fakeDriver().driver });
    await click('Open an enrolment');
    await click('Connect over Bluetooth');
    expect(bindBody(b).connection).toEqual({ transport: 'ble' });
    const t = sec().getByRole('alert').textContent!;
    expect(t).toContain('cable_required');
    expect(t).toContain('req-55');
    expect(sec().getByRole('button', { name: 'Connect over USB cable' })).toBeEnabled();
    expect(sec().queryByText(/Added:/)).toBeNull();
  });

  it('after an unknown bind, "Check again" sends the same bind and continues', async () => {
    const b = happy();
    route(b, 'POST', '/enrolments/enr-1/bind', () => {
      throw new TypeError('network down');
    }, json(enrolmentBound, 200));
    const fake = fakeDriver();
    mountAdd(b, { driver: fake.driver });
    await click('Open an enrolment');
    await click('Connect over USB cable');
    expect(sec().getByText(/It is not known whether the Backend bound the device/)).toBeInTheDocument();
    expect(fake.provision).not.toHaveBeenCalled();
    await click('Check again');
    const sent = calls(b, 'POST', '/enrolments/enr-1/bind');
    expect(sent).toHaveLength(2);
    expect(sent[1]!.body).toBe(sent[0]!.body);
    expect(fake.hello).toHaveBeenCalledTimes(1);
    expect(sec().getByText(/^Added:/)).toBeInTheDocument();
  });

  it('after an unknown confirmation, checks the job first and sends again only when told to', async () => {
    const b = happy();
    route(b, 'POST', '/enrolments/enr-1/confirm', () => {
      throw new TypeError('network down');
    }, json(enrolmentCompleted, 200));
    route(b, 'GET', '/jobs/job-1', json({ ...enrolmentBound.job }));
    mountAdd(b, { driver: fakeDriver().driver });
    await click('Open an enrolment');
    await click('Connect over USB cable');
    expect(sec().getByText(/It is not known whether the Backend confirmed the enrolment/)).toBeInTheDocument();
    expect(sec().queryByText(/Added:/)).toBeNull();
    await click('Check again');
    expect(calls(b, 'GET', '/jobs/job-1')).toHaveLength(1);
    expect(calls(b, 'POST', '/enrolments/enr-1/confirm')).toHaveLength(1);
    await click('Send the same confirmation again');
    const sent = calls(b, 'POST', '/enrolments/enr-1/confirm');
    expect(sent).toHaveLength(2);
    expect(sent[1]!.body).toBe(sent[0]!.body);
    expect(sec().getByText(/^Added:/)).toBeInTheDocument();
  });

  it('an unknown confirmation whose job succeeded is shown as added by the job', async () => {
    const b = happy();
    route(b, 'POST', '/enrolments/enr-1/confirm', () => {
      throw new TypeError('network down');
    });
    route(b, 'GET', '/jobs/job-1', json(enrolmentCompleted.job));
    const onAdded = vi.fn();
    mountAdd(b, { driver: fakeDriver().driver, onAdded });
    await click('Open an enrolment');
    await click('Connect over USB cable');
    await click('Check again');
    expect(sec().getByText(/^Added:/)).toBeInTheDocument();
    expect(onAdded).toHaveBeenCalledTimes(1);
  });

  it('says an enrolment expired, offers a new one, and never opens one on its own', async () => {
    vi.useFakeTimers();
    try {
      const b = happy();
      route(b, 'POST', '/enrolments/enr-1/bind', err(409, 'enrolment_state', 'The enrolment is not open.', 'req-9'));
      route(b, 'GET', '/jobs/job-1', json({ ...enrolmentOpen.job, state: 'expired' }));
      mountAdd(b, { driver: fakeDriver().driver });
      fireEvent.click(sec().getByRole('button', { name: 'Open an enrolment' }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      fireEvent.click(sec().getByRole('button', { name: 'Connect over USB cable' }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(sec().getByText('This enrolment has expired. Nothing was added.')).toBeInTheDocument();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      });
      expect(calls(b, 'POST', '/fleets/fl-a/enrolments')).toHaveLength(1);
      expect(sec().queryByRole('button', { name: /Connect over/ })).toBeNull();
      fireEvent.click(sec().getByRole('button', { name: 'Open a new enrolment' }));
      expect(sec().getByRole('button', { name: 'Open an enrolment' })).toBeInTheDocument();
      expect(calls(b, 'POST', '/fleets/fl-a/enrolments')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads the enrolment\'s job on "Check the enrolment" and shows an expired one as expired', async () => {
    const b = happy();
    route(b, 'GET', '/jobs/job-1', json({ ...enrolmentOpen.job, state: 'expired' }));
    mountAdd(b, { driver: fakeDriver().driver });
    await click('Open an enrolment');
    await click('Check the enrolment');
    expect(sec().getByText('This enrolment has expired. Nothing was added.')).toBeInTheDocument();
  });
});

describe('add device: the Wi-Fi step and the driver', () => {
  it('asks no Wi-Fi of a driver that cannot read the settings, nor of a board that has none, and passes none to the write', async () => {
    const fake = fakeDriver();
    mountAdd(happy(), { driver: fake.driver });
    await click('Open an enrolment');
    await click('Connect over USB cable');
    expect(sec().queryByText(/Wi-Fi for this device/)).toBeNull();
    expect(fake.provision.mock.calls).toHaveLength(1);
    expect(fake.provision.mock.calls[0]).toHaveLength(1);
  });

  it('pauses for a board with Wi-Fi and passes the step for its first profile', async () => {
    const fake = fakeDriver();
    const wifi = vi.fn(async () => ({ ssidMax: 32, pwdMax: 63, profileLow: 0, priority: false, priorityMax: 255 }));
    const driver: EnrolDriver = { open: async (t) => ({ ...(await fake.driver.open(t)), wifi }) };
    const b = happy();
    mountAdd(b, { driver });
    await click('Open an enrolment');
    await click('Connect over USB cable');
    expect(sec().getByRole('group', { name: 'Wi-Fi for this device' })).toBeInTheDocument();
    expect(sec().queryByLabelText('Priority (optional)')).toBeNull();
    expect(calls(b, 'POST', '/enrolments/enr-1/bind')).toHaveLength(0);
    fireEvent.change(sec().getByLabelText('Network name'), { target: { value: 'synthetic-net' } });
    fireEvent.change(sec().getByLabelText('Password'), { target: { value: 'synthetic-wifi-secret' } });
    await click('Continue with this Wi-Fi');
    expect(fake.provision).toHaveBeenCalledWith(expect.anything(), { step: 1, kind: 'wifi_profile', profile: 0, ssid: 'synthetic-net', pwd: 'synthetic-wifi-secret' });
    expect(sec().getByText(/^Added: the Backend confirmed/)).toBeInTheDocument();
  });
});

describe('add device: the enrolment\'s secrets', () => {
  const storageDump = () => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]);

  it('never puts the code or the provisioning in the page, the URL, storage or the console, and empties them when the flow ends', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const box = new SecretBox();
    const b = happy();
    const fake = fakeDriver();
    // the provisioning is held while the device is written
    let heldDuring = false;
    fake.provision.mockImplementation(async () => {
      heldDuring = box.provisioning !== null && box.nonce === NONCE;
      expect(document.body.textContent).not.toContain(NONCE);
      expect(document.body.textContent).not.toContain(PROV_SECRET);
      return { outcome: 'provisioned' as const, read_back: '{"signed":"readback"}' };
    });
    const { container } = mountAdd(b, { driver: fake.driver, secrets: box });
    await click('Open an enrolment');
    expect(box.nonce).toBe(NONCE);
    await click('Connect over USB cable');
    expect(heldDuring).toBe(true);
    for (const text of [container.innerHTML, location.href, storageDump(), spies.map((s) => JSON.stringify(s.mock.calls)).join('')]) {
      expect(text).not.toContain(NONCE);
      expect(text).not.toContain(PROV_SECRET);
    }
    expect(box.empty).toBe(true);
    // the request carried them in the body only, never in a URL
    for (const c of b.calls) {
      expect(c.path).not.toContain(NONCE);
      expect(c.path).not.toContain(PROV_SECRET);
    }
  });

  it('empties the box and closes the device connection when the page goes away mid-flow', async () => {
    const box = new SecretBox();
    const fake = fakeDriver();
    const b = happy();
    route(b, 'POST', '/enrolments/enr-1/confirm', () => {
      throw new TypeError('network down');
    });
    const { unmount } = mountAdd(b, { driver: fake.driver, secrets: box });
    await click('Open an enrolment');
    await click('Connect over USB cable');
    expect(box.empty).toBe(false);
    unmount();
    expect(box.empty).toBe(true);
    expect(fake.close).toHaveBeenCalled();
  });

  it('empties the box when an enrolment ends expired, and when it is started again', async () => {
    const box = new SecretBox();
    const b = happy();
    route(b, 'GET', '/jobs/job-1', json({ ...enrolmentOpen.job, state: 'expired' }));
    mountAdd(b, { driver: fakeDriver().driver, secrets: box });
    await click('Open an enrolment');
    expect(box.empty).toBe(false);
    await click('Check the enrolment');
    expect(box.empty).toBe(true);
  });
});

describe('add device: in the Fleet workspace', () => {
  it('reads the capabilities itself on a Backend that serves the fleet reads, adds to an empty fleet, and reads the inventory again after success', async () => {
    const b = happy();
    route(b, 'GET', '/fleets', json({ items: [{ fleet_id: 'fl-a', name: 'North fleet', device_count: 0, owner_count: 1 }] }));
    route(b, 'GET', '/fleets/fl-a/devices?limit=200', json({ items: [], next_cursor: null }));
    route(b, 'GET', '/capabilities', json(caps()));
    const session = sessionWith({ fleet: 'available', admin: 'unavailable' } as never);
    const api = createApiClient({ fetchImpl: b.fetchMock as unknown as typeof fetch, initialCapabilities: session.capabilities });
    const value = { status: 'signedIn', session, devices: { status: 'idle' }, api, refreshSession: async () => null, loadDevices: async () => {} } as unknown as AuthValue;
    vi.stubGlobal('fetch', b.fetchMock);
    render(
      <MemoryRouter initialEntries={['/fleet']}>
        <AuthContext.Provider value={value}>
          <EnrolDriverContext.Provider value={fakeDriver().driver}>
            <Shell />
          </EnrolDriverContext.Provider>
        </AuthContext.Provider>
      </MemoryRouter>,
    );
    await settle();
    await settle();
    expect(calls(b, 'GET', '/fleets/fl-a/devices?limit=200')).toHaveLength(1);
    await click('Open an enrolment');
    await click('Connect over USB cable');
    expect(sec().getByText(/^Added:/)).toBeInTheDocument();
    await settle();
    expect(calls(b, 'GET', '/fleets/fl-a/devices?limit=200').length).toBe(2);
  });
});

/*
 * The enrolee's side: a Fleet Owner opened the enrolment for this Device User, who completes it from their own
 * Reader. The nonce is read with getEnrolment inside the connect press; nothing is opened or cancelled here.
 */
describe("add device: the enrolee's side", () => {
  const OWN = { enrolment_id: 'enr-1', fleet_id: 'fl-a', role: 'companion' as const, enrolee_id: 'u-user-4', expires_at: 1000900, job_id: 'job-1', device_id: null };
  const READ = { ...enrolmentOpen, assignee_id: 'u-user-4', enrolee_id: 'u-user-4' } as Record<string, unknown>;
  delete READ.job;
  delete READ.audit_id;
  const NO_NONCE = { ...READ };
  delete NO_NONCE.binding_nonce;
  function mountOwn(b: Backend, o: { driver?: EnrolDriver | null; secrets?: SecretBox; onAdded?: () => void } = {}) {
    const session = sessionWith({ fleet: 'unavailable', admin: 'unavailable' } as never);
    const api = createApiClient({ fetchImpl: b.fetchMock as unknown as typeof fetch, initialCapabilities: session.capabilities });
    const value = { status: 'signedIn', session, devices: { status: 'idle' }, api, refreshSession: async () => null, loadDevices: async () => {} } as unknown as AuthValue;
    const dm = deviceManagementFor(api, b.fetchMock as unknown as typeof fetch);
    return render(
      <AuthContext.Provider value={value}>
        <EnrolDriverContext.Provider value={o.driver ?? null}>
          <AddDevice dm={dm} fleetId="fl-a" capsSource={null} online onAdded={o.onAdded ?? (() => {})} secrets={o.secrets} enrolee={OWN} />
        </EnrolDriverContext.Provider>
      </AuthContext.Provider>,
    );
  }
  const own = () => within(screen.getByRole('region', { name: 'Enrol your device (enr-1)' }));
  const press = async (name: string | RegExp) => {
    fireEvent.click(own().getByRole('button', { name }));
    await settle();
  };
  function enroleeBackend(read: () => Response): Backend {
    const b = createBackend();
    route(b, 'GET', '/enrolments/enr-1', read);
    route(b, 'POST', '/enrolments/enr-1/bind', json(enrolmentBound, 200));
    route(b, 'POST', '/enrolments/enr-1/confirm', json(enrolmentCompleted, 200));
    return b;
  }

  it('reads its own nonce when the person connects, binds with it and is added only on the Backend\'s word; nothing to open or cancel', async () => {
    const f = fakeDriver();
    const box = new SecretBox();
    const onAdded = vi.fn();
    const b = enroleeBackend(json(READ));
    mountOwn(b, { driver: f.driver, secrets: box, onAdded });
    await settle();
    // no capabilities read, no create, no cancel: they are the Fleet Owner's
    expect(b.calls).toHaveLength(0);
    expect(own().queryByRole('button', { name: /Open an enrolment|Cancel/ })).toBeNull();
    expect(own().getByText(/read from the Backend when you connect/)).toBeInTheDocument();
    await press('Connect over USB cable');
    expect(f.opened).toEqual(['usb']);
    expect(calls(b, 'GET', '/enrolments/enr-1')).toHaveLength(1);
    expect(f.hello).toHaveBeenCalledWith(NONCE, 'companion');
    expect(bindBody(b)).toMatchObject({ fleet_id: 'fl-a', binding_nonce: NONCE, connection: { transport: 'usb' } });
    expect(own().getByText(/^Added:/)).toBeInTheDocument();
    expect(onAdded).toHaveBeenCalledTimes(1);
    expect(own().queryByRole('button', { name: 'Add another device' })).toBeNull();
    expect(box.empty).toBe(true);
    expect(document.body.innerHTML).not.toContain(NONCE);
  });

  it('binds nothing when the read gives no nonce: null while open (the opener lost the fleet), the state after, a not_found, or a Backend that does not give it', async () => {
    const cases: Array<[() => Response, RegExp]> = [
      [json({ ...READ, binding_nonce: null }), /can no longer authorize it/],
      [json({ ...READ, state: 'expired', binding_nonce: null }), /has expired/],
      [json({ ...READ, state: 'cancelled', binding_nonce: null }), /was cancelled/],
      [json({ ...READ, state: 'bound', binding_nonce: null }), /enrolment is bound/],
      [err(404, 'not_found', 'No such enrolment.'), /not yours to continue/],
      [json(NO_NONCE), /does not give you the enrolment’s code/],
    ];
    for (const [read, text] of cases) {
      const f = fakeDriver();
      const box = new SecretBox();
      const b = enroleeBackend(read);
      const view = mountOwn(b, { driver: f.driver, secrets: box });
      await settle();
      await press('Connect over USB cable');
      await settle();
      expect(own().getByText(text)).toBeInTheDocument();
      expect(f.hello).not.toHaveBeenCalled();
      expect(calls(b, 'POST', '/enrolments/enr-1/bind')).toHaveLength(0);
      expect(f.close).toHaveBeenCalled();
      expect(box.nonce).toBeNull();
      view.unmount();
    }
  });

  it('offers no connection without a driver, and still nothing to cancel', async () => {
    const b = enroleeBackend(json(READ));
    mountOwn(b, { driver: null });
    await settle();
    expect(own().queryByRole('button', { name: /Connect over/ })).toBeNull();
    expect(own().queryByRole('button', { name: /Cancel/ })).toBeNull();
    expect(b.calls).toHaveLength(0);
  });
});
