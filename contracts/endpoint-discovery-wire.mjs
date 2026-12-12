// Real test vectors for the wire details of the endpoint discovery contract (contracts/endpoint-discovery/v1/fixtures/wire.json).
// Unlike the stand-in of endpoint-discovery-reference.mjs these use node:crypto: Ed25519 keys made from fixed synthetic
// seeds, the RFC 8785 (JCS) bytes a signature covers, and the SPKI pin of a P-256 key made from a fixed scalar.
// A seed is the SHA-256 of the UTF-8 text `mecon-test-seed:<label>`; nothing here is a secret or belongs to anything real.
import { createECDH, createHash, createPrivateKey, createPublicKey, sign as edSign, verify as edVerify } from 'node:crypto';
import { canon, deploymentIdOf } from './endpoint-discovery-reference.mjs';

export const SEED_PREFIX = 'mecon-test-seed:';
/** The 32-byte seed of a label. */
export const seedOf = (label) => createHash('sha256').update(`${SEED_PREFIX}${label}`, 'utf8').digest();
const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');
const privateKeyOf = (label) => createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, seedOf(label)]), format: 'der', type: 'pkcs8' });
/** The public key of a label as a document carries it: the 32 raw bytes, base64url without padding (43 characters). */
export const publicKeyOf = (label) => createPublicKey(privateKeyOf(label)).export({ format: 'jwk' }).x;
/** The text a signature covers: the RFC 8785 (JCS) canonical form of the document without its signature. For objects, arrays, strings and integers sorted keys and no white space are exactly JCS. */
export const jcsOf = (doc) => { const { signature, ...rest } = doc; return canon(rest); };
/** Signs UTF-8 text with the key of a label: the 64 raw bytes, base64url without padding (86 characters). Ed25519 is deterministic. */
export const signText = (label, text) => edSign(null, Buffer.from(text, 'utf8'), privateKeyOf(label)).toString('base64url');
/** True when `signature` is a signature of the UTF-8 text by the public key text. Refuses any text that is not exactly 86 base64url characters. */
export function verifyText(publicKey, text, signature) {
  if (typeof signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(signature) || typeof publicKey !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(publicKey)) return false;
  const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: publicKey }, format: 'jwk' });
  return edVerify(null, Buffer.from(text, 'utf8'), key, Buffer.from(signature, 'base64url'));
}
export { deploymentIdOf };

/** The P-256 key of a label: the scalar is the SHA-256 of the seed text, taken as is (it lies below the group order). Returns its SPKI DER. */
export function spkiOf(label) {
  const d = seedOf(label);
  const key = createPrivateKey({ key: { kty: 'EC', crv: 'P-256', d: d.toString('base64url'), ...pointOf(d) }, format: 'jwk' });
  return createPublicKey(key).export({ format: 'der', type: 'spki' });
}
function pointOf(d) {
  // The public point by the ECDH object, which accepts a private scalar and gives the uncompressed point.
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(d);
  const p = ecdh.getPublicKey();
  return { x: p.subarray(1, 33).toString('base64url'), y: p.subarray(33, 65).toString('base64url') };
}
/** The pin of a leaf certificate's key: the SHA-256 of its DER SubjectPublicKeyInfo, base64url without padding (43 characters). */
export const pinOfSpki = (der) => createHash('sha256').update(der).digest('base64url');
/** True when the DER is a SubjectPublicKeyInfo of a P-256 key. */
export function isP256Spki(der) {
  try { const j = createPublicKey({ key: der, format: 'der', type: 'spki' }).export({ format: 'jwk' }); return j.kty === 'EC' && j.crv === 'P-256'; } catch { return false; }
}
