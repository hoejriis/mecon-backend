// An independent HPKE (RFC 9180) base-mode seal for the custody tests, written on node:crypto alone:
// DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, ChaCha20-Poly1305. It shares no code with the core.
//
//   node hpke_seal.mjs seal  <recipient_pk_hex> <info_text> <plaintext_hex> [ephemeral_sk_hex]  -> {"enc": hex, "ct": hex}
//   node hpke_seal.mjs rfc                                                    -> the RFC 9180 A.2.1 seal, as above
import { createCipheriv, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync } from 'node:crypto';

const hex = (b) => Buffer.from(b).toString('hex');
const KEM = Buffer.concat([Buffer.from('KEM'), Buffer.from([0, 0x20])]);
const SUITE = Buffer.concat([Buffer.from('HPKE'), Buffer.from([0, 0x20, 0, 1, 0, 3])]);
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();
const extract = (salt, ikm) => hmac(salt.length ? salt : Buffer.alloc(32), ikm);
const expand = (prk, info, len) => {
  let t = Buffer.alloc(0); let out = Buffer.alloc(0);
  for (let i = 1; out.length < len; i++) { t = hmac(prk, Buffer.concat([t, info, Buffer.from([i])])); out = Buffer.concat([out, t]); }
  return out.subarray(0, len);
};
const lExtract = (suite, salt, label, ikm) => extract(salt, Buffer.concat([Buffer.from('HPKE-v1'), suite, Buffer.from(label), ikm]));
const lExpand = (suite, prk, label, info, len) => expand(prk, Buffer.concat([Buffer.from([len >> 8, len & 255]), Buffer.from('HPKE-v1'), suite, Buffer.from(label), info]), len);

const PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex');
const SPKI = Buffer.from('302a300506032b656e032100', 'hex');
const priv = (sk) => createPrivateKey({ key: Buffer.concat([PKCS8, sk]), format: 'der', type: 'pkcs8' });
const pub = (pk) => createPublicKey({ key: Buffer.concat([SPKI, pk]), format: 'der', type: 'spki' });
const pubOf = (k) => createPublicKey(k).export({ format: 'der', type: 'spki' }).subarray(-32);

function seal(pkR, info, pt, aad = Buffer.alloc(0), skE = null) {
  const eph = skE ? priv(skE) : generateKeyPairSync('x25519').privateKey;
  const enc = pubOf(eph);
  const dh = diffieHellman({ privateKey: eph, publicKey: pub(pkR) });
  const shared = lExpand(KEM, lExtract(KEM, Buffer.alloc(0), 'eae_prk', dh), 'shared_secret', Buffer.concat([enc, pkR]), 32);
  const ctx = Buffer.concat([Buffer.from([0]), lExtract(SUITE, Buffer.alloc(0), 'psk_id_hash', Buffer.alloc(0)), lExtract(SUITE, Buffer.alloc(0), 'info_hash', info)]);
  const secret = lExtract(SUITE, shared, 'secret', Buffer.alloc(0));
  const key = lExpand(SUITE, secret, 'key', ctx, 32);
  const nonce = lExpand(SUITE, secret, 'base_nonce', ctx, 12);
  const c = createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 });
  c.setAAD(aad);
  const ct = Buffer.concat([c.update(pt), c.final(), c.getAuthTag()]);
  return { enc: hex(enc), ct: hex(ct) };
}

const [mode, ...args] = process.argv.slice(2);
if (mode === 'seal') {
  const [pk, info, pt, sk] = args;
  console.log(JSON.stringify(seal(Buffer.from(pk, 'hex'), Buffer.from(info, 'utf8'), Buffer.from(pt, 'hex'), Buffer.alloc(0),
    sk ? Buffer.from(sk, 'hex') : null)));
} else if (mode === 'rfc') {
  // RFC 9180 A.2.1: info, skEm, pkRm, the first encryption's aad and pt
  const r = seal(Buffer.from('4310ee97d88cc1f088a5576c77ab0cf5c3ac797f3d95139c6c84b5429c59662a', 'hex'),
    Buffer.from('4f6465206f6e2061204772656369616e2055726e', 'hex'),
    Buffer.from('4265617574792069732074727574682c20747275746820626561757479', 'hex'), Buffer.from('436f756e742d30', 'hex'),
    Buffer.from('f4ec9b33b792c372c1d2c2063507b684ef925b8c75a42dbcbf57d63ccd381600', 'hex'));
  console.log(JSON.stringify(r));
} else { console.error('usage: seal|rfc'); process.exit(2); }
