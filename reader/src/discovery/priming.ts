/**
 * Priming (contracts/endpoint-discovery/v1, "PWA origin and cache continuity"): every cloud and proxy endpoint
 * origin's shell and service worker must be installed before it is needed, since an outage of the origin left is
 * exactly when the new one cannot be fetched. Enrolment loads each other origin once in a hidden frame; the page
 * there starts as it always does and installs its service worker, then the frame is removed.
 *
 * Never a local endpoint or one with a pinned key (rules web-no-local, tls-web), and never the Reader's own origin.
 * The frame is allowed by the CSP only for the origins the deployment configured (see csp.ts). Whether a browser
 * keeps what a frame installed for the origin's own first-party use is not established (storage partitioning).
 */
import type { CatalogueEndpoint } from './catalogue';
import { PRIME_FRAGMENT } from './handoff';
import { webMayUse } from './identity';

export const PRIME_FRAME_MS = 20_000;

/** The origins to prime: the cloud and proxy endpoints on the public certificate store, other than this one. */
export function primeTargets(endpoints: readonly CatalogueEndpoint[], ownOrigin: string): string[] {
  const out: string[] = [];
  for (const e of endpoints) if (webMayUse(e) && e.origin !== ownOrigin && !out.includes(e.origin)) out.push(e.origin);
  return out;
}

export interface PrimeEnv {
  document: Pick<Document, 'createElement'> & { body: Pick<HTMLElement, 'appendChild'> };
  setTimeout(fn: () => void, ms: number): unknown;
}

/** Loads each target once in a hidden frame and removes it. Returns the origins primed. */
export function primeOrigins(env: PrimeEnv, endpoints: readonly CatalogueEndpoint[], ownOrigin: string, ms: number = PRIME_FRAME_MS): string[] {
  const targets = primeTargets(endpoints, ownOrigin);
  for (const origin of targets) {
    const frame = env.document.createElement('iframe');
    frame.hidden = true;
    frame.tabIndex = -1;
    frame.setAttribute('aria-hidden', 'true');
    frame.title = '';
    frame.referrerPolicy = 'no-referrer';
    frame.src = new URL('/', origin).href + PRIME_FRAGMENT;
    env.document.body.appendChild(frame);
    env.setTimeout(() => frame.remove(), ms);
  }
  return targets;
}
