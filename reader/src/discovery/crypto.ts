/**
 * The few primitives the endpoint-discovery contract needs, on WebCrypto only (no dependency): base64url text,
 * SHA-256, Ed25519 verification and the Deployment id.
 *
 * Ed25519 in WebCrypto ships in Chrome 137, Firefox 129 and Safari 17. A browser without it cannot verify a
 * catalogue, and the Reader then verifies nothing and uses no discovered endpoint ("unsupported_crypto"): it never
 * falls back to trusting an unverified document. The contract's reference uses node:crypto, the same algorithm.
 */
import { signedText } from './jcs';

export const KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{86}$/;

export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function toBase64Url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

export async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

/** `dep_` and the first 32 hex digits of the SHA-256 of the 32 raw bytes of the genesis public key. */
export async function deploymentIdOf(genesisKey: string): Promise<string | null> {
  if (!KEY_PATTERN.test(genesisKey)) return null;
  return `dep_${hex(await sha256(fromBase64Url(genesisKey))).slice(0, 32)}`;
}

/** The Ed25519 base point, a valid public key: an all-zero key is a small-order point some engines refuse to import. */
const BASE_POINT = Uint8Array.from([0x58, ...new Array<number>(31).fill(0x66)]);

/** Whether this browser can verify Ed25519 at all. */
export async function ed25519Available(): Promise<boolean> {
  try {
    await crypto.subtle.importKey('raw', BASE_POINT, 'Ed25519', false, ['verify']);
    return true;
  } catch {
    return false;
  }
}

/** True only when `signature` (86 base64url characters) is a valid Ed25519 signature of the UTF-8 text by `publicKey`. */
export async function verifyText(publicKey: string, text: string, signature: unknown): Promise<boolean> {
  if (typeof signature !== 'string' || !SIGNATURE_PATTERN.test(signature) || !KEY_PATTERN.test(publicKey)) return false;
  try {
    const key = await crypto.subtle.importKey('raw', fromBase64Url(publicKey), 'Ed25519', false, ['verify']);
    return await crypto.subtle.verify('Ed25519', key, fromBase64Url(signature), new TextEncoder().encode(text));
  } catch {
    return false;
  }
}

/** Verifies a signed document: the signature covers the canonical form of every other field. */
export function verifyDocument(publicKey: string, doc: Record<string, unknown>): Promise<boolean> {
  return verifyText(publicKey, signedText(doc), doc.signature);
}

/** A fresh challenge: 16 random bytes as base64url (22 characters; the contract allows 8 to 64). */
export function freshNonce(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
}
