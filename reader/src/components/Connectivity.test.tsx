import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DeviceContext, type DevicesValue } from '../device/DeviceContext';
import type { LocalDeviceHandle } from '../messaging/localPath';
import { Connectivity, linkShown } from './Connectivity';

function handle(link: string, phase = 'idle'): LocalDeviceHandle {
  return { getSnapshot: () => ({ link, phase }), subscribe: () => () => {} } as unknown as LocalDeviceHandle;
}

function devices(over: Partial<DevicesValue> = {}): DevicesValue {
  return { handles: {}, hasApi: () => true, connect: vi.fn(async () => null), disconnect: vi.fn(async () => {}), ...over };
}

afterEach(() => {
  vi.restoreAllMocks(); // here, not in a test body, so a failing assertion cannot leak a spy into later tests
});

function renderWith(v: DevicesValue) {
  return render(
    <DeviceContext.Provider value={v}>
      <Connectivity />
    </DeviceContext.Provider>,
  );
}

describe('linkShown', () => {
  it.each([
    [false, undefined, 'not supported here', null],
    [true, undefined, 'not connected', 'connect'],
    [true, { link: 'unsupported', phase: 'idle' }, 'not supported here', null],
    [true, { link: 'requesting', phase: 'choosing' }, 'connecting…', null],
    [true, { link: 'connected', phase: 'detecting' }, 'identifying…', 'disconnect'],
    [true, { link: 'connected', phase: 'ready' }, 'connected', 'disconnect'],
    [true, { link: 'connected', phase: 'failed' }, 'not identified', 'disconnect'],
    [true, { link: 'connected', phase: 'closed' }, 'not connected', 'connect'],
    [true, { link: 'denied', phase: 'failed' }, 'access refused', 'connect'],
    [true, { link: 'busy', phase: 'failed' }, 'in use elsewhere', 'connect'],
    [true, { link: 'unplugged', phase: 'closed' }, 'unplugged', 'connect'],
    [true, { link: 'disconnected', phase: 'closed' }, 'not connected', 'connect'],
    [true, { link: 'idle', phase: 'idle' }, 'not connected', 'connect'],
  ])('api %s, snapshot %j: %s', (hasApi, snap, text, action) => {
    const s = linkShown(hasApi, snap);
    expect(s.text).toBe(text);
    expect(s.action).toBe(action);
  });

  it('calls only a ready link connected', () => {
    for (const phase of ['opening', 'detecting', 'failed', 'closed']) {
      expect(linkShown(true, { link: 'connected', phase }).text).not.toBe('connected');
    }
  });
});

describe('Connectivity', () => {
  it('shows the Backend and both device paths in one labelled group', () => {
    renderWith(devices());
    const group = screen.getByRole('group', { name: 'Connectivity' });
    expect(group).toHaveTextContent('Backend: online');
    expect(screen.getByTestId('conn-usb')).toHaveTextContent('USB: not connected');
    expect(screen.getByTestId('conn-ble')).toHaveTextContent('Bluetooth: not connected');
  });

  it('shows the Backend as offline when the browser is offline', () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    renderWith(devices());
    expect(screen.getByTestId('conn-backend')).toHaveTextContent('Backend: offline (this device)');
  });

  it('tells a browser without the API apart from a device that is not connected, and offers no control for it', () => {
    renderWith(devices({ hasApi: (p) => p === 'usb' }));
    expect(screen.getByTestId('conn-ble')).toHaveTextContent('Bluetooth: not supported here');
    expect(screen.queryByRole('button', { name: 'Connect Bluetooth' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Connect USB' })).toBeInTheDocument();
  });

  it('connects only when the person taps, and shows why a connection failed', async () => {
    const connect = vi.fn(async () => 'No device was chosen.');
    renderWith(devices({ connect }));
    expect(connect).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Connect USB' }));
    expect(connect).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledWith('usb');
    expect(await screen.findByRole('status')).toHaveTextContent('No device was chosen.');
  });

  it('offers Disconnect for a connected device, and disconnects only that path', async () => {
    const disconnect = vi.fn(async () => {});
    renderWith(devices({ disconnect, handles: { ble: handle('connected', 'ready') } }));
    expect(screen.getByTestId('conn-ble')).toHaveTextContent('Bluetooth: connected');
    await userEvent.click(screen.getByRole('button', { name: 'Disconnect Bluetooth' }));
    expect(disconnect).toHaveBeenCalledWith('ble');
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});
