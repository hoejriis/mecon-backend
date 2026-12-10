/**
 * The device's signed binding of its id to its node key, checked on the Reader before a bind.
 *
 * SOURCE (hoejriis/mecon-firmware, public): docs/contract/AUTHORITY.md section 3.5 and
 * src/helpers/iface/DevIdSig.h. A device answers `hello` with `args.nonce` (or the console line
 * `get device.id <nonce>`) with `device_id_sig_nonce`: the Ed25519 signature by its node key over the
 * raw bytes `MECON-DEVID-v1`, 0x00, the device id (16 bytes), the node key (32 bytes) and the nonce's
 * ASCII bytes, with no other separator. On the wire the id and the key are lowercase hex and the
 * signature is standard base64 with padding (88 characters).
 *
 * The node key checked against is the one the device presented in the same answer: on a first
 * enrolment the Reader holds no other. A signature by any other key (the firmware's public vector
 * `device_id_binding_foreign`), over another nonce or another id, or in any other form, is refused.
 * The Backend verifies the same signature again at the bind (device management `dm-enrol-binding`);
 * this check keeps the Reader from binding, and then writing to, a device that did not prove it holds
 * the key the provisioning names.
 */

export const DEVID_DOMAIN = 'MECON-DEVID-v1';

const HEX32 = /^[0-9a-f]{32}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const SIG_B64 = /^[A-Za-z0-9+/]{86}==$/;
/** The firmware's nonce alphabet: 0 to 32 characters of `[0-9A-Za-z._-]` (empty for the binding without a nonce). */
const NONCE = /^[0-9A-Za-z._-]{0,32}$/;

const hexBytes = (h: string): Uint8Array<ArrayBuffer> => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));

/** The exact bytes the node key signs for this id, key and nonce. Throws on input not in the firmware's form. */
export function deviceIdMessage(deviceId: string, nodeKey: string, nonce: string): Uint8Array<ArrayBuffer> {
  if (!HEX32.test(deviceId) || !HEX64.test(nodeKey) || !NONCE.test(nonce)) throw new Error('the device id, node key or nonce is not in the firmware form');
  const domain = new TextEncoder().encode(DEVID_DOMAIN);
  const tail = new TextEncoder().encode(nonce);
  const out = new Uint8Array(domain.length + 1 + 16 + 32 + tail.length);
  out.set(domain, 0);
  out[domain.length] = 0;
  out.set(hexBytes(deviceId), domain.length + 1);
  out.set(hexBytes(nodeKey), domain.length + 1 + 16);
  out.set(tail, domain.length + 1 + 16 + 32);
  return out;
}

/**
 * Whether `sig` is the node key's binding of this device id for this nonce. False for a signature that
 * does not verify and for any input not in the firmware's form; it never throws for a bad answer. It
 * throws only when this browser cannot verify Ed25519 at all, so that the caller fails closed and says why.
 */
export async function verifyDeviceIdBinding(deviceId: string, nodeKey: string, nonce: string, sig: string): Promise<boolean> {
  if (!HEX32.test(deviceId) || !HEX64.test(nodeKey) || !NONCE.test(nonce) || !SIG_B64.test(sig)) return false;
  let sigBytes: Uint8Array<ArrayBuffer>;
  try {
    sigBytes = Uint8Array.from(atob(sig), (c) => c.charCodeAt(0));
  } catch {
    return false;
  }
  if (sigBytes.length !== 64) return false;
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey('raw', hexBytes(nodeKey), { name: 'Ed25519' }, false, ['verify']);
  } catch (e) {
    // A key of the right length that WebCrypto will not take: either no Ed25519 here, or not a curve point.
    if (e instanceof DOMException && e.name === 'NotSupportedError') throw new Error('This browser cannot verify an Ed25519 signature.', { cause: e });
    return false;
  }
  try {
    return await crypto.subtle.verify({ name: 'Ed25519' }, key, sigBytes, deviceIdMessage(deviceId, nodeKey, nonce));
  } catch {
    return false;
  }
}
