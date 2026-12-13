/**
 * Proving an endpoint (contracts/endpoint-discovery/v1, "Proving an endpoint"; rules id-proof, id-refusals,
 * id-rate, tls-web, web-no-local). The web Reader asks `GET /.well-known/mecon/endpoints/v1/identity?nonce=` of
 * an endpoint with a fresh random nonce and believes the answer only when the instance key the verified catalogue
 * lists signed it, for this Deployment, this instance, this host and this nonce.
 *
 * A browser cannot vouch for a Local Backend or pin a key, so it never probes a `local` endpoint nor one with
 * `pinned_spki`, whatever its state: `webMayUse` is checked before any request is made.
 */
import { hostOf, type CatalogueEndpoint } from './catalogue';
import { freshNonce, verifyDocument } from './crypto';

export const CATALOGUE_ROUTE = '/.well-known/mecon/endpoints/v1/catalogue';
export const IDENTITY_ROUTE = '/.well-known/mecon/endpoints/v1/identity';
export const PROBE_TIMEOUT_MS = 5000;

export interface IdentityAnswer {
  contract: string;
  deployment_id: string;
  instance_id: string;
  host: string;
  nonce: string;
  authz_age_s: number;
  id_scope: 'deployment' | 'instance';
  catalogue_version: number;
  signature: string;
}

export type IdentityRefusal = 'deployment_mismatch' | 'instance_mismatch' | 'host_mismatch' | 'nonce_mismatch' | 'bad_signature' | 'catalogue_unproven' | 'malformed';

export type ProbeOutcome =
  /** The answer proved the endpoint. */
  | { kind: 'ok'; answer: IdentityAnswer; rttMs: number }
  /** No usable answer in time: a failed probe. */
  | { kind: 'fail' }
  /** 429: no answer, neither proves nor fails the endpoint; the next probe waits. */
  | { kind: 'throttled'; retryAfterS: number }
  /** An answer that is wrong. The endpoint is refused and sent nothing. */
  | { kind: 'refused'; reason: IdentityRefusal }
  /** Not for a web client (local, or needs a pinned key): never requested. Not a failure. */
  | { kind: 'unsupported' };

/** Rules `web-no-local` and `tls-web`: only cloud and proxy endpoints on the public certificate store. */
export function webMayUse(e: Pick<CatalogueEndpoint, 'kind' | 'tls'>): boolean {
  return (e.kind === 'cloud' || e.kind === 'proxy') && e.tls.mode === 'public_ca';
}

export interface ProbeDeps {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** Milliseconds, monotonic enough to time a round trip. */
  nowMs: () => number;
  /** The Deployment id this Reader is pinned to. */
  deploymentId: string;
  nonce?: () => string;
  timeoutMs?: number;
}

async function withTimeout<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ctl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      run(ctl.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          ctl.abort();
          reject(new Error('timeout'));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Verifies an identity answer against the endpoint the catalogue lists and the nonce that was sent. */
export async function verifyIdentity(e: CatalogueEndpoint, body: unknown, nonce: string, deploymentId: string): Promise<{ ok: true; answer: IdentityAnswer } | { ok: false; reason: IdentityRefusal }> {
  const b = body as Partial<IdentityAnswer> | null;
  if (!b || typeof b !== 'object' || Array.isArray(b) || typeof b.signature !== 'string' || !Number.isInteger(b.catalogue_version) || !Number.isInteger(b.authz_age_s)) return { ok: false, reason: 'malformed' };
  if (b.deployment_id !== deploymentId) return { ok: false, reason: 'deployment_mismatch' };
  if (b.instance_id !== e.instance_id) return { ok: false, reason: 'instance_mismatch' };
  if (b.host !== hostOf(e.origin)) return { ok: false, reason: 'host_mismatch' };
  if (b.nonce !== nonce) return { ok: false, reason: 'nonce_mismatch' };
  if (!(await verifyDocument(e.instance_key, b as Record<string, unknown>))) return { ok: false, reason: 'bad_signature' };
  return { ok: true, answer: b as IdentityAnswer };
}

/** One identity probe. A fresh random nonce per call, never reused. */
export async function probeIdentity(e: CatalogueEndpoint, d: ProbeDeps): Promise<ProbeOutcome> {
  if (!webMayUse(e)) return { kind: 'unsupported' };
  const nonce = (d.nonce ?? freshNonce)();
  const started = d.nowMs();
  let res: Response;
  let body: unknown;
  try {
    const got = await withTimeout(d.timeoutMs ?? PROBE_TIMEOUT_MS, async (signal) => {
      // No credentials: the identity route is public and a session cookie never goes to another origin (neg-cookie).
      const r = await d.fetch(`${e.origin}${IDENTITY_ROUTE}?nonce=${encodeURIComponent(nonce)}`, { method: 'GET', credentials: 'omit', cache: 'no-store', redirect: 'error', signal });
      return { r, body: r.status === 200 ? await r.json() : null };
    });
    res = got.r;
    body = got.body;
  } catch {
    return { kind: 'fail' };
  }
  if (res.status === 429) {
    const s = Number(res.headers.get('Retry-After'));
    return { kind: 'throttled', retryAfterS: Number.isFinite(s) && s > 0 ? s : 10 };
  }
  if (res.status !== 200) return { kind: 'fail' };
  const v = await verifyIdentity(e, body, nonce, d.deploymentId);
  if (!v.ok) return { kind: 'refused', reason: v.reason };
  return { kind: 'ok', answer: v.answer, rttMs: Math.max(0, d.nowMs() - started) };
}

/**
 * The catalogue from one endpoint, unparsed (it is verified by CatalogueStore, never trusted for where it came
 * from). A session cookie goes only to the Reader's own origin.
 */
export async function fetchCatalogueFrom(e: CatalogueEndpoint, d: Pick<ProbeDeps, 'fetch' | 'timeoutMs'> & { ownOrigin: string }): Promise<unknown | null> {
  if (!webMayUse(e)) return null;
  try {
    return await withTimeout(d.timeoutMs ?? PROBE_TIMEOUT_MS, async (signal) => {
      const r = await d.fetch(`${e.origin}${CATALOGUE_ROUTE}`, { method: 'GET', credentials: e.origin === d.ownOrigin ? 'same-origin' : 'omit', cache: 'no-store', redirect: 'error', signal });
      return r.status === 200 ? await r.json() : null;
    });
  } catch {
    return null;
  }
}
