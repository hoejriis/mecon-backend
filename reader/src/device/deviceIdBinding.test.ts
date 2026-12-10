import { afterEach, describe, expect, it, vi } from 'vitest';
import { deviceIdMessage, verifyDeviceIdBinding } from './deviceIdBinding';
import vectors from './fixtures/device_id_binding.vectors.json';

/*
 * The firmware's public vectors (fixtures/device_id_binding.vectors.json, copied unchanged from
 * hoejriis/mecon-firmware): the device node key's binding of a device id with no nonce and with a
 * nonce, and a valid signature by another key over the same id, which must be refused.
 */
const NODE = vectors.keys['device node'].public_key;
const OTHER = vectors.keys['instance a'].public_key;
const plain = vectors.device_id_binding;
const withNonce = vectors.device_id_binding_nonce;
const foreign = vectors.device_id_binding_foreign;
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');

describe("the device id binding, against the firmware's public vectors", () => {
  it('builds exactly the bytes the firmware signs, with and without a nonce', () => {
    expect(hex(deviceIdMessage(plain.device_id, NODE, ''))).toBe(plain.signed_bytes_hex);
    expect(hex(deviceIdMessage(withNonce.device_id, NODE, withNonce.nonce))).toBe(withNonce.signed_bytes_hex);
  });

  it('accepts the device node key binding its id, with and without a nonce', async () => {
    expect(await verifyDeviceIdBinding(plain.device_id, NODE, '', plain.sig)).toBe(true);
    expect(await verifyDeviceIdBinding(withNonce.device_id, NODE, withNonce.nonce, withNonce.sig)).toBe(true);
  });

  it('refuses the foreign binding: a valid signature by another key over this id', async () => {
    expect(await verifyDeviceIdBinding(foreign.device_id, NODE, '', foreign.sig)).toBe(false);
    // It is a real signature, by the other key: refused because it is not this device's key.
    expect(await verifyDeviceIdBinding(foreign.device_id, OTHER, '', foreign.sig)).toBe(true);
  });

  it('refuses a signature over another nonce, and one without the nonce for a nonce', async () => {
    expect(await verifyDeviceIdBinding(withNonce.device_id, NODE, 'r-7.nonce_B', withNonce.sig)).toBe(false);
    expect(await verifyDeviceIdBinding(withNonce.device_id, NODE, '', withNonce.sig)).toBe(false);
    expect(await verifyDeviceIdBinding(plain.device_id, NODE, withNonce.nonce, plain.sig)).toBe(false);
  });

  it('refuses a signature for another device id, and one presented with another node key', async () => {
    expect(await verifyDeviceIdBinding('ff112233445566778899aabbccddeeff', NODE, withNonce.nonce, withNonce.sig)).toBe(false);
    expect(await verifyDeviceIdBinding(withNonce.device_id, OTHER, withNonce.nonce, withNonce.sig)).toBe(false);
  });

  it('refuses a changed signature', async () => {
    const bytes = Uint8Array.from(atob(withNonce.sig), (c) => c.charCodeAt(0));
    bytes[10] = bytes[10]! ^ 1;
    expect(await verifyDeviceIdBinding(withNonce.device_id, NODE, withNonce.nonce, btoa(String.fromCharCode(...bytes)))).toBe(false);
  });

  it('refuses a malformed answer without throwing', async () => {
    const id = withNonce.device_id;
    const n = withNonce.nonce;
    const s = withNonce.sig;
    const cases: Array<[string, string, string, string]> = [
      [id, NODE, n, s.slice(0, -2)], // no padding
      [id, NODE, n, `${s.slice(0, -3)}===`], // too much padding
      [id, NODE, n, `${s.slice(0, 40)}*${s.slice(41)}`], // not base64
      [id, NODE, n, `${s}AAAA`], // too long
      [id, NODE, n, ''],
      [id.toUpperCase(), NODE, n, s], // the firmware's hex is lowercase
      [id.slice(2), NODE, n, s],
      [id, NODE.slice(2), n, s],
      [id, NODE.toUpperCase(), n, s],
      [id, NODE, 'bad nonce', s], // outside the nonce alphabet
      [id, NODE, 'x'.repeat(33), s], // longer than 32
    ];
    for (const [a, b, c, d] of cases) expect(await verifyDeviceIdBinding(a, b, c, d), JSON.stringify([a, b, c, d])).toBe(false);
    expect(() => deviceIdMessage(id, NODE, 'bad nonce')).toThrow();
  });

  describe('where WebCrypto will not take the key', () => {
    afterEach(() => vi.restoreAllMocks());

    it('throws when this browser has no Ed25519 at all, so the caller fails closed and says why', async () => {
      vi.spyOn(crypto.subtle, 'importKey').mockRejectedValueOnce(new DOMException('no Ed25519', 'NotSupportedError'));
      await expect(verifyDeviceIdBinding(withNonce.device_id, NODE, withNonce.nonce, withNonce.sig)).rejects.toThrow(/cannot verify/);
    });

    it('refuses a key WebCrypto rejects for any other reason', async () => {
      vi.spyOn(crypto.subtle, 'importKey').mockRejectedValueOnce(new DOMException('not a point', 'DataError'));
      expect(await verifyDeviceIdBinding(withNonce.device_id, NODE, withNonce.nonce, withNonce.sig)).toBe(false);
    });
  });
});
