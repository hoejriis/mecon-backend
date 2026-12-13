/**
 * The Reader's Content-Security-Policy, built from one place so the Caddy file and `vite preview` cannot drift
 * (a test compares them). With no endpoint origins configured the policy is exactly the strict single-origin one.
 *
 * Configured, it names only the web origins of the Deployment's cloud and proxy endpoints (never a scheme,
 * a wildcard, a local endpoint or a pinned-key one) in three places, and no others:
 *  - connect-src: the identity and catalogue probes of the other origins (endpoint-discovery, "Proving an endpoint");
 *  - frame-src: the hidden frame that primes another origin's shell and service worker;
 *  - frame-ancestors: the same frame, as seen from the origin that is primed.
 */
import type { CatalogueEndpoint } from './catalogue';

/** Space-separated https origins, read at deploy time by Caddy (`{$MECON_ENDPOINT_ORIGINS}`) and by `vite preview`. */
export const ENDPOINT_ORIGINS_ENV = 'MECON_ENDPOINT_ORIGINS';

// A lowercase DNS host (letters, digits, hyphens, dots) and an optional port. No scheme other than https, no
// wildcard, no path, no userinfo.
const ORIGIN = /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?::[0-9]{1,5})?$/;

/** The configured origins; refuses anything that is not a plain https origin, so a typo can never widen the policy. */
export function parseEndpointOrigins(value: string | undefined | null): string[] {
  const out: string[] = [];
  for (const o of (value ?? '').split(/\s+/).filter(Boolean)) {
    if (!ORIGIN.test(o)) throw new Error(`${ENDPOINT_ORIGINS_ENV}: "${o}" is not a plain https origin`);
    if (!out.includes(o)) out.push(o);
  }
  return out;
}

/**
 * The origins a catalogue's endpoints would put in the policy: cloud and proxy endpoints on the public certificate
 * store only. A local endpoint and a pinned one are never in it (rules web-no-local, tls-web).
 */
export function cspOriginsOf(endpoints: ReadonlyArray<Pick<CatalogueEndpoint, 'kind' | 'tls' | 'origin'>>): string[] {
  const out: string[] = [];
  for (const e of endpoints) {
    if ((e.kind === 'cloud' || e.kind === 'proxy') && e.tls.mode === 'public_ca' && !out.includes(e.origin)) out.push(e.origin);
  }
  return out;
}

export function buildCsp(origins: readonly string[] = []): string {
  for (const o of origins) if (!ORIGIN.test(o)) throw new Error(`CSP origin "${o}" is not a plain https origin`);
  const list = origins.length > 0 ? ` ${origins.join(' ')}` : '';
  return [
    "default-src 'self'",
    'img-src \'self\' data:',
    `connect-src 'self'${list}`,
    ...(origins.length > 0 ? [`frame-src${list}`] : []),
    "style-src 'self'",
    "script-src 'self'",
    origins.length > 0 ? `frame-ancestors${list}` : "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; ');
}
