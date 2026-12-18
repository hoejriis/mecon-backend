/**
 * The signed endpoint catalogue of a Deployment (contracts/endpoint-discovery/v1): its shape, and the checks a
 * client makes before it believes one. Rules: cat-signed, cat-genesis, cat-id-form, cat-given-pin, cat-chain,
 * cat-deployment, cat-rollback, cat-expiry, cat-forms, cat-origin, cat-limits, cat-rotation.
 */
import { deploymentIdOf, ed25519Available, KEY_PATTERN, SIGNATURE_PATTERN, verifyDocument } from './crypto';
import { jcs, signedText } from './jcs';

export type EndpointKind = 'local' | 'cloud' | 'proxy';
export type Tls = { mode: 'public_ca' } | { mode: 'pinned_spki'; pins: string[] };

export interface CatalogueEndpoint {
  id: string;
  kind: EndpointKind;
  instance_id: string;
  instance_key: string;
  origin: string;
  tls: Tls;
  rtt_hint_ms?: number;
}

export interface RootLink {
  from: string;
  to: string;
  signature: string;
}

/** How the Deployment id is formed: the hash of the genesis key (the default), or the id the Deployment's devices pinned (a taken-over one). */
export type IdForm = 'derived' | 'given';

export interface Catalogue {
  contract: string;
  deployment_id: string;
  /** Absent means `derived`. */
  deployment_id_form?: IdForm;
  form: 'public' | 'full';
  genesis_key: string;
  root_key: string;
  root_chain: RootLink[];
  version: number;
  issued_at: number;
  expires_at: number;
  endpoints: CatalogueEndpoint[];
  revoked_instances: string[];
  signature: string;
}

/** The numbers of the contract (its `PARAMS`), in seconds. */
export const CATALOGUE_MAX_VALIDITY_S = 30 * 24 * 3600;
export const CATALOGUE_GRACE_S = 90 * 24 * 3600;
export const MAX_ENDPOINTS = 8;
export const MAX_CHAIN = 16;

export type CatalogueRefusal =
  | 'malformed'
  | 'insecure_origin'
  | 'origin_has_path'
  | 'duplicate_endpoint'
  | 'unknown_kind'
  | 'address_in_public_form'
  | 'too_many_endpoints'
  | 'validity_too_long'
  | 'deployment_mismatch'
  | 'genesis_mismatch'
  | 'bad_chain'
  | 'unknown_root'
  | 'bad_signature'
  | 'rollback'
  | 'version_conflict'
  | 'expired'
  | 'unsupported_crypto'
  | 'unknown_id_form'
  | 'given_id_unpinned'
  | 'pinned_pair_mismatch';

export type CatalogueCheck = { ok: true } | { ok: false; reason: CatalogueRefusal };

const ID_FORMS: readonly string[] = ['derived', 'given'];
const KINDS: readonly string[] = ['local', 'cloud', 'proxy'];
const ORIGIN = /^https:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?$/;
const DEPLOYMENT_ID = /^dep_[0-9a-f]{32}$/;
const INSTANCE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const ENDPOINT_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** An endpoint that is not for the public form: a pinned key, or an address literal for a host. */
export const isPrivateEntry = (e: Pick<CatalogueEndpoint, 'tls' | 'origin'>): boolean =>
  e.tls?.mode === 'pinned_spki' || /^https:\/\/\d{1,3}(\.\d{1,3}){3}(:\d+)?$/.test(e.origin ?? '');

/** The host the identity answer must name for an origin: the host without its port. */
export const hostOf = (origin: string): string => origin.replace(/^https:\/\//, '').replace(/:\d+$/, '');

function shapeRefusal(doc: unknown): CatalogueRefusal | null {
  if (!isObj(doc)) return 'malformed';
  if (typeof doc.contract !== 'string' || !/^mecon-endpoint-discovery\/\d+\.\d+\.\d+(-draft\.\d+)?$/.test(doc.contract)) return 'malformed';
  if (typeof doc.deployment_id !== 'string' || !DEPLOYMENT_ID.test(doc.deployment_id)) return 'malformed';
  if (doc.deployment_id_form !== undefined && (typeof doc.deployment_id_form !== 'string' || !ID_FORMS.includes(doc.deployment_id_form))) return 'unknown_id_form';
  if (doc.form !== 'public' && doc.form !== 'full') return 'malformed';
  if (typeof doc.genesis_key !== 'string' || !KEY_PATTERN.test(doc.genesis_key)) return 'malformed';
  if (typeof doc.root_key !== 'string' || !KEY_PATTERN.test(doc.root_key)) return 'malformed';
  if (typeof doc.signature !== 'string' || !SIGNATURE_PATTERN.test(doc.signature)) return 'malformed';
  if (!isInt(doc.version) || doc.version < 1 || !isInt(doc.issued_at) || !isInt(doc.expires_at) || doc.expires_at < 1) return 'malformed';
  if (!Array.isArray(doc.root_chain) || doc.root_chain.length > MAX_CHAIN) return 'malformed';
  for (const l of doc.root_chain) {
    if (!isObj(l) || typeof l.from !== 'string' || typeof l.to !== 'string' || !KEY_PATTERN.test(l.from) || !KEY_PATTERN.test(l.to) || typeof l.signature !== 'string' || !SIGNATURE_PATTERN.test(l.signature)) return 'malformed';
  }
  if (!Array.isArray(doc.revoked_instances) || !doc.revoked_instances.every((x) => typeof x === 'string' && INSTANCE_ID.test(x))) return 'malformed';
  if (!Array.isArray(doc.endpoints) || doc.endpoints.length < 1) return 'malformed';
  if (doc.endpoints.length > MAX_ENDPOINTS) return 'too_many_endpoints';
  const ids = new Set<string>();
  for (const e of doc.endpoints) {
    if (!isObj(e) || typeof e.id !== 'string' || !ENDPOINT_ID.test(e.id)) return 'malformed';
    if (typeof e.origin !== 'string') return 'malformed';
    if (!ORIGIN.test(e.origin)) return /^https:\/\//.test(e.origin) ? 'origin_has_path' : 'insecure_origin';
    if (ids.has(e.id)) return 'duplicate_endpoint';
    ids.add(e.id);
    if (typeof e.kind !== 'string' || !KINDS.includes(e.kind)) return 'unknown_kind';
    if (typeof e.instance_id !== 'string' || !INSTANCE_ID.test(e.instance_id) || typeof e.instance_key !== 'string' || !KEY_PATTERN.test(e.instance_key)) return 'malformed';
    const tls = e.tls;
    if (!isObj(tls)) return 'malformed';
    if (tls.mode === 'pinned_spki') {
      if (!Array.isArray(tls.pins) || tls.pins.length < 1 || tls.pins.length > 4 || !tls.pins.every((p) => typeof p === 'string' && KEY_PATTERN.test(p))) return 'malformed';
    } else if (tls.mode !== 'public_ca') return 'malformed';
  }
  return null;
}

/** What a client holds to judge the next catalogue against (the same data as the persisted record, see catalogueStore). */
export interface Pinned {
  deployment_id: string;
  /** The genesis key and id form of the pinned pair (cat-given-pin). */
  genesis_key: string;
  id_form: IdForm;
  root_key: string;
  version: number;
  /** The canonical text (RFC 8785, without the signature) of the held document of each form, at the held version. */
  canonical: { public?: string; full?: string };
}

export interface CheckContext {
  /** Seconds since the epoch. */
  now: number;
  /** At enrolment: the Deployment id the invitation carries. */
  invitedDeployment?: string;
  /** After enrolment: what is held. Exactly one of `invitedDeployment` and `pinned` is given. */
  pinned?: Pinned | null;
  /**
   * At enrolment: where the catalogue came from. `own_origin` only for a web Reader reading its own origin, its trust
   * anchor; absent or `other` for anything else (a native client has no own origin).
   */
  source?: 'own_origin' | 'other';
}

/**
 * Checks a fetched catalogue. Nothing is changed and no network is used. Order as the contract's reference:
 * shape, form, Deployment, genesis, chain, signature, rollback, version conflict, expiry.
 */
export async function checkCatalogue(raw: unknown, ctx: CheckContext): Promise<CatalogueCheck> {
  const bad = shapeRefusal(raw);
  if (bad) return { ok: false, reason: bad };
  const doc = raw as Catalogue;
  if (doc.form === 'public' && doc.endpoints.some(isPrivateEntry)) return { ok: false, reason: 'address_in_public_form' };
  if (doc.expires_at - doc.issued_at > CATALOGUE_MAX_VALIDITY_S) return { ok: false, reason: 'validity_too_long' };
  const pinned = ctx.pinned ?? null;
  const idForm: IdForm = doc.deployment_id_form ?? 'derived';
  if (pinned && (idForm === 'given' || pinned.id_form === 'given')) {
    // A given id is judged against the pinned pair, exactly, form included (cat-given-pin).
    if (idForm !== pinned.id_form || doc.deployment_id !== pinned.deployment_id || doc.genesis_key !== pinned.genesis_key) return { ok: false, reason: 'pinned_pair_mismatch' };
  } else {
    const expected = pinned ? pinned.deployment_id : ctx.invitedDeployment;
    // Never accept a catalogue of another Deployment, signed or not (cat-deployment, neg-cross-deployment).
    if (!expected || doc.deployment_id !== expected) return { ok: false, reason: 'deployment_mismatch' };
  }
  if (idForm === 'given') {
    // Only an enrolment reaches here with a given id (a pinned one was judged above, and an enrolment's id is the
    // invited one). The id proves nothing about the genesis key, so the pair is bound by the origin the Reader was
    // loaded from, or not at all.
    if (!pinned && ctx.source !== 'own_origin') return { ok: false, reason: 'given_id_unpinned' };
  } else if ((await deploymentIdOf(doc.genesis_key)) !== doc.deployment_id) {
    // A derived id proves the genesis key (cat-genesis); a right id with another key, whatever it is called, is refused.
    return { ok: false, reason: 'genesis_mismatch' };
  }
  if (!(await ed25519Available())) return { ok: false, reason: 'unsupported_crypto' };

  const links = doc.root_chain;
  const start = pinned ? pinned.root_key : doc.genesis_key;
  if (pinned && doc.root_key === pinned.root_key) {
    // The root held signed it: no chain needed.
  } else {
    // At enrolment every link from the genesis key; later every link from the root held (cat-chain).
    const from = pinned ? links.findIndex((l) => l.from === start) : 0;
    if (pinned && from < 0) return { ok: false, reason: 'unknown_root' };
    let at = start;
    for (const l of links.slice(from < 0 ? 0 : from)) {
      if (l.from !== at || !(await verifyDocument(l.from, { from: l.from, to: l.to, signature: l.signature }))) return { ok: false, reason: 'bad_chain' };
      at = l.to;
    }
    if (at !== doc.root_key) return { ok: false, reason: 'bad_chain' };
  }
  if (!(await verifyDocument(doc.root_key, doc as unknown as Record<string, unknown>))) return { ok: false, reason: 'bad_signature' };

  if (pinned) {
    if (doc.version < pinned.version) return { ok: false, reason: 'rollback' };
    if (doc.version === pinned.version) {
      const held = pinned.canonical[doc.form];
      if (held !== undefined && held !== signedText(doc as unknown as Record<string, unknown>)) return { ok: false, reason: 'version_conflict' };
    }
  }
  if (ctx.now >= doc.expires_at) return { ok: false, reason: 'expired' };
  return { ok: true };
}

export type CatalogueState = 'none' | 'valid' | 'stale' | 'dead';

/** valid before the expiry; stale from the expiry on (endpoints still used); dead 90 days after it (nothing used). */
export function catalogueState(doc: Pick<Catalogue, 'expires_at'> | null, now: number): CatalogueState {
  if (!doc) return 'none';
  if (now < doc.expires_at) return 'valid';
  return now < doc.expires_at + CATALOGUE_GRACE_S ? 'stale' : 'dead';
}

export { jcs };
