/**
 * Test helpers: real Ed25519 keys from the contract's synthetic seeds (the SHA-256 of `mecon-test-seed:<label>`),
 * and signed catalogues and identity answers for a made-up Deployment on reserved example hosts.
 * Nothing here is secret or belongs to anything real.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Catalogue, CatalogueEndpoint } from './catalogue';
import { deploymentIdOf, fromBase64Url, toBase64Url } from './crypto';
import { jcs, signedText } from './jcs';
import type { IdentityAnswer } from './identity';
import type { KvStore } from '../storage/migrations';

const PKCS8_ED25519 = Uint8Array.from(Buffer.from('302e020100300506032b657004220420', 'hex'));

const seedOf = async (label: string) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`mecon-test-seed:${label}`)));

const keys = new Map<string, { pub: string; priv: CryptoKey }>();
export async function keyOf(label: string): Promise<{ pub: string; priv: CryptoKey }> {
  const hit = keys.get(label);
  if (hit) return hit;
  const pkcs8 = new Uint8Array(PKCS8_ED25519.length + 32);
  pkcs8.set(PKCS8_ED25519);
  pkcs8.set(await seedOf(label), PKCS8_ED25519.length);
  const priv = await crypto.subtle.importKey('pkcs8', pkcs8, 'Ed25519', true, ['sign']);
  const jwk = await crypto.subtle.exportKey('jwk', priv);
  // The public key is the `x` of the private key's JWK.
  const k = { pub: jwk.x!, priv };
  keys.set(label, k);
  return k;
}

export async function sign(label: string, doc: Record<string, unknown>): Promise<string> {
  const { priv } = await keyOf(label);
  return toBase64Url(new Uint8Array(await crypto.subtle.sign('Ed25519', priv, new TextEncoder().encode(signedText(doc)))));
}

export async function signed<T extends Record<string, unknown>>(label: string, body: T): Promise<T & { signature: string }> {
  return { ...body, signature: await sign(label, body) };
}

export const T0 = 1_800_000_000;
export const DAY = 24 * 3600;

export interface World {
  deploymentId: string;
  /** The genesis public key of the Deployment. */
  genesisKey: string;
  endpoints: CatalogueEndpoint[];
  catalogue(over?: Partial<Catalogue>, signer?: string): Promise<Catalogue>;
}

/** A Deployment with a local, a cloud and a proxy endpoint (the local and the proxy of one Local Backend: one instance). */
export async function makeWorld(genesisLabel = 'genesis'): Promise<World> {
  const genesis = (await keyOf(genesisLabel)).pub;
  const deploymentId = (await deploymentIdOf(genesis))!;
  const endpoints: CatalogueEndpoint[] = [
    { id: 'ep-local', kind: 'local', instance_id: 'L1', instance_key: (await keyOf('instance-local')).pub, origin: 'https://local.example.test', tls: { mode: 'public_ca' } },
    { id: 'ep-cloud', kind: 'cloud', instance_id: 'C1', instance_key: (await keyOf('instance-cloud')).pub, origin: 'https://cloud.example.test', tls: { mode: 'public_ca' } },
    { id: 'ep-proxy', kind: 'proxy', instance_id: 'L1', instance_key: (await keyOf('instance-local')).pub, origin: 'https://proxy.example.test', tls: { mode: 'public_ca' } },
  ];
  return {
    deploymentId,
    genesisKey: genesis,
    endpoints,
    async catalogue(over = {}, signer = genesisLabel) {
      const body = {
        contract: 'mecon-endpoint-discovery/1.0.0-draft.5',
        deployment_id: deploymentId,
        form: 'full' as const,
        genesis_key: genesis,
        root_key: (await keyOf(signer)).pub,
        root_chain: [],
        version: 1,
        issued_at: T0,
        expires_at: T0 + 30 * DAY,
        endpoints,
        revoked_instances: [],
        ...over,
      };
      return signed(signer, body) as unknown as Catalogue;
    },
  };
}

export async function identityAnswer(instanceLabel: string, over: Partial<Omit<IdentityAnswer, 'signature'>> & { host: string; nonce: string; deployment_id: string; instance_id: string }): Promise<IdentityAnswer> {
  const body = { contract: 'mecon-endpoint-discovery/1.0.0-draft.5', authz_age_s: 0, id_scope: 'deployment' as const, catalogue_version: 1, ...over };
  return signed(instanceLabel, body) as unknown as IdentityAnswer;
}

export class MemoryKv implements KvStore {
  map = new Map<string, unknown>();
  async get(k: string) { return this.map.get(k); }
  async put(k: string, v: unknown) { this.map.set(k, structuredClone(v)); }
  async delete(k: string) { this.map.delete(k); }
  async keys(prefix: string) { return [...this.map.keys()].filter((k) => k.startsWith(prefix)); }
}

/** The contract's own vectors (fixtures/wire.json). */
export function wireVectors(): Array<Record<string, any>> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const p = resolve(import.meta.dirname, '../../../contracts/endpoint-discovery/v1/fixtures/wire.json');
  return JSON.parse(readFileSync(p, 'utf8')).vectors;
}
export { jcs, fromBase64Url };
