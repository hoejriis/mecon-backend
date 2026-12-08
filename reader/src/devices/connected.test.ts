import type { Identity } from '../api/types';
import type { LocalDeviceHandle } from '../messaging/localPath';
import { connectedDevices, connectedLinks, pathsText } from './connected';

const ident = (id: string, prefix: string, device_id: string | null): Identity => ({ id, display_name: id, public_key_prefix: prefix, device_id, can_send: true });
const ALICE = ident('idn_a', 'a1b2c3', 'dev_a');
const BOB = ident('idn_b', 'b0b0', 'dev_b');

function handle(link: string, phase: string, publicKey: string | null): LocalDeviceHandle {
  const companion = publicKey === null ? null : { selfInfo: { publicKey } };
  return { getSnapshot: () => ({ link, phase, companion }) } as unknown as LocalDeviceHandle;
}

describe('connectedLinks', () => {
  it('lists only links that are connected and ready, with the device key', () => {
    expect(
      connectedLinks({
        usb: handle('connected', 'ready', 'a1b2c3ff'),
        ble: handle('connected', 'detecting', 'b0b0ff'),
      }),
    ).toEqual([{ path: 'usb', ownKey: 'a1b2c3ff' }]);
    expect(connectedLinks({ ble: handle('disconnected', 'ready', 'b0b0ff') })).toEqual([]);
    expect(connectedLinks({ ble: handle('connected', 'ready', null) })).toEqual([{ path: 'ble', ownKey: null }]);
    expect(connectedLinks({})).toEqual([]);
  });
});

describe('connectedDevices', () => {
  it('marks the one device whose identity owns the connected key', () => {
    const r = connectedDevices([{ path: 'usb', ownKey: 'A1B2C3FF00' }], [BOB, ALICE]);
    expect([...r.byId]).toEqual([['dev_a', ['usb']]]);
    expect(r.unidentified).toEqual([]);
  });

  it('marks both paths when the same device is connected over each', () => {
    const r = connectedDevices([{ path: 'usb', ownKey: 'a1b2c3ff' }, { path: 'ble', ownKey: 'a1b2c3ff' }], [ALICE]);
    expect([...r.byId]).toEqual([['dev_a', ['usb', 'ble']]]);
  });

  it('marks a device two identities of it agree on', () => {
    const r = connectedDevices([{ path: 'ble', ownKey: 'a1b2c3ff' }], [ALICE, ident('idn_a2', 'a1b2', 'dev_a')]);
    expect([...r.byId]).toEqual([['dev_a', ['ble']]]);
  });

  it.each([
    ['the device gave no key', null, [ALICE]],
    ['no identity owns the key', 'ccdd', [ALICE, BOB]],
    ['the owning identity names no device', 'a1b2c3ff', [ident('idn_a', 'a1b2c3', null)]],
    ['the owners name two devices', 'a1b2c3ff', [ALICE, ident('idn_x', 'a1b2', 'dev_x')]],
    ['an owner names no device beside one that does', 'a1b2c3ff', [ALICE, ident('idn_x', 'a1b2', null)]],
    ['an empty prefix owns nothing', 'a1b2c3ff', [ident('idn_e', '', 'dev_e')]],
  ] as const)('marks nothing when %s', (_, ownKey, identities) => {
    const r = connectedDevices([{ path: 'usb', ownKey }], identities);
    expect(r.byId.size).toBe(0);
    expect(r.unidentified).toEqual(['usb']);
  });
});

describe('pathsText', () => {
  it('names the paths in a fixed order', () => {
    expect(pathsText(['usb'])).toBe('USB');
    expect(pathsText(['ble'])).toBe('Bluetooth');
    expect(pathsText(['ble', 'usb'])).toBe('USB and Bluetooth');
  });
});
