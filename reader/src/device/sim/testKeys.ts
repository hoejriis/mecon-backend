/**
 * The firmware's public test keys, for the SIMULATED device only. hoejriis/mecon-firmware
 * (tools/mecon_auth_vectors.py) derives each from a public label: the seed is SHA-256 of
 * "mecon-firmware public test key: <label>". They are valid nowhere; anyone can derive them. The
 * simulated enrolment device signs with the `device node` key, so its answers are checked with real
 * Ed25519 against the same key the firmware's public vectors use (fixtures/device_id_binding.vectors.json).
 */

/** PKCS #8 wrapping of a raw 32-byte Ed25519 seed (RFC 8410). */
const PKCS8_ED25519_PREFIX = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);

export type TestKeyLabel = 'device node' | 'instance a';

const cache = new Map<TestKeyLabel, Promise<CryptoKey>>();

function privateKey(label: TestKeyLabel): Promise<CryptoKey> {
  let k = cache.get(label);
  if (!k) {
    k = (async () => {
      const seed = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`mecon-firmware public test key: ${label}`)));
      const pkcs8 = new Uint8Array(PKCS8_ED25519_PREFIX.length + 32);
      pkcs8.set(PKCS8_ED25519_PREFIX, 0);
      pkcs8.set(seed, PKCS8_ED25519_PREFIX.length);
      return crypto.subtle.importKey('pkcs8', pkcs8, { name: 'Ed25519' }, false, ['sign']);
    })();
    cache.set(label, k);
  }
  return k;
}

/** The test key's Ed25519 signature over `bytes`, as standard padded base64. */
export async function signWithTestKey(label: TestKeyLabel, bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, await privateKey(label), bytes));
  return btoa(String.fromCharCode(...sig));
}
