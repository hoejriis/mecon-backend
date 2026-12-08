import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { createApiClient } from '../api/client';
import type { Device, Identity } from '../api/types';
import { AuthContext, type AuthValue } from '../auth/AuthContext';
import { Shell } from '../App';
import { DeviceContext, type DevicesValue } from '../device/DeviceContext';
import type { LocalDeviceHandle } from '../messaging/localPath';
import { fx } from './backend';

/*
 * Device Settings marks the device connected to this browser: the connected device's own key, through
 * the identity whose prefix starts it, to the device that identity names. Synthetic ids and keys only.
 */

const device = (id: string, label: string): Device => ({
  id,
  label,
  role: 'companion',
  capability_evidence: {},
  battery_pct: 80,
  reachability: 'online',
  observed_at: '2030-01-01T00:00:00Z',
});
const DEVICES = [device('dev_synthetic_pocket', 'Pocket companion'), device('dev_synthetic_desk', 'Desk companion')];
const IDENTITIES: Identity[] = [
  { id: 'idn_synthetic_pocket', display_name: 'Pocket', public_key_prefix: 'a1b2c3', device_id: 'dev_synthetic_pocket', can_send: true },
  { id: 'idn_synthetic_desk', display_name: 'Desk', public_key_prefix: 'd4e5f6', device_id: 'dev_synthetic_desk', can_send: true },
];

function handle(link: string, phase: string, publicKey: string | null): LocalDeviceHandle {
  const companion = publicKey === null ? null : { selfInfo: { publicKey } };
  return { getSnapshot: () => ({ link, phase, trust: 'trusted', detected: null, companion }), subscribe: () => () => {} } as unknown as LocalDeviceHandle;
}

function renderWith(handles: DevicesValue['handles'], messaging = 'available') {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (new URL(url, 'http://reader.invalid').pathname.endsWith('/identities')) {
        return new Response(JSON.stringify({ items: IDENTITIES, next_cursor: null, as_of: '2030-01-01T00:00:00Z' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('Not Found', { status: 404 });
    }),
  );
  const session = { ...fx.session, capabilities: { ...fx.session.capabilities, messaging } } as AuthValue['session'];
  const auth = {
    status: 'signedIn',
    session,
    devices: { status: 'ready', items: DEVICES },
    api: createApiClient({ initialCapabilities: session!.capabilities }),
    refreshSession: async () => null,
    loadDevices: async () => {},
  } as unknown as AuthValue;
  const devices: DevicesValue = { handles, hasApi: () => true, connect: async () => null, disconnect: async () => {} };
  return render(
    <MemoryRouter initialEntries={['/settings/devices']}>
      <AuthContext.Provider value={auth}>
        <DeviceContext.Provider value={devices}>
          <Shell />
        </DeviceContext.Provider>
      </AuthContext.Provider>
    </MemoryRouter>,
  );
}

const row = (label: string) => screen.getByText(label).closest('li')!;

afterEach(() => vi.unstubAllGlobals());

describe('Device Settings: the connected device', () => {
  it('marks the listed device whose identity owns the connected key, and no other', async () => {
    renderWith({ usb: handle('connected', 'ready', 'D4E5F6AA00') });
    expect(await within(row('Desk companion')).findByText('Connected over USB')).toBeInTheDocument();
    expect(within(row('Pocket companion')).queryByText(/Connected over/)).toBeNull();
    // A space keeps the mark apart from the facts when the row is read out.
    expect(row('Desk companion').querySelector('.row-line')!.textContent).toBe('Desk companion companion · online · battery 80% Connected over USB');
    expect(screen.queryByText(/cannot be told/)).toBeNull();
  });

  it('says a connected device is not identified, and marks none, when no identity owns its key', async () => {
    renderWith({ ble: handle('connected', 'ready', 'ccddee00') });
    expect(await screen.findByText(/A device is connected over Bluetooth\. Which of your devices it is cannot be told/)).toBeInTheDocument();
    expect(screen.queryByText(/^Connected over/)).toBeNull();
  });

  it('marks nothing while the link is not ready', async () => {
    renderWith({ usb: handle('connected', 'detecting', 'd4e5f6aa00') });
    expect(await screen.findByText('Desk companion')).toBeInTheDocument();
    expect(screen.queryByText(/Connected over/)).toBeNull();
    expect(screen.queryByText(/A device is connected/)).toBeNull();
  });

  it('marks nothing, and claims nothing, when the identities cannot be read', async () => {
    renderWith({ usb: handle('connected', 'ready', 'd4e5f6aa00') }, 'unavailable');
    expect(await screen.findByText('Desk companion')).toBeInTheDocument();
    expect(screen.queryByText(/Connected over/)).toBeNull();
    expect(screen.queryByText(/A device is connected/)).toBeNull();
  });
});
