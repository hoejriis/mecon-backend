import type { Page } from '@playwright/test';

/**
 * How long a worker that called `skipWaiting()` can stay `installed`: Chromium activates it only when the old worker has
 * no work left, and gives the old one up to 5 minutes for that. On a loaded runner an old worker sometimes uses all of it
 * (Issue #458: 6 of 400 repeats, each activated after 300 s). The 30 s on top are for the activation itself.
 */
export const ACTIVATION_LIMIT_MS = 330_000;

/**
 * Waits until the registration's newest worker (installing, else waiting) reaches one of `states`, or becomes
 * redundant. It listens to the worker's own `statechange` events instead of racing a clock: on a runner shared with
 * mutation shards the browser can take far longer to fetch, install and activate a worker than on an idle machine.
 * Returns the state reached, or 'none' when the registration has no newer worker (it already settled). After `limitMs`
 * it fails and says which states the workers were in; the test's own time limit must be longer.
 */
export function newestWorkerReaches(page: Page, states: ServiceWorkerState[], limitMs = 90_000): Promise<string> {
  return page.evaluate(async ({ want, limit }) => {
    const reg = await navigator.serviceWorker.getRegistration();
    const w = reg?.installing ?? reg?.waiting ?? null;
    if (!reg || !w) return 'none';
    const done = (s: string) => want.includes(s as ServiceWorkerState) || s === 'redundant';
    if (done(w.state)) return w.state;
    return new Promise<string>((resolve, reject) => {
      const on = () => {
        if (!done(w.state)) return;
        clearTimeout(timer);
        w.removeEventListener('statechange', on);
        resolve(w.state);
      };
      const timer = setTimeout(() => {
        w.removeEventListener('statechange', on);
        reject(new Error(`the new service worker did not reach ${want.join(' or ')} within ${limit / 1000} s: it is `
          + `${w.state}, and the active worker is ${reg.active?.state ?? 'none'}`));
      }, limit);
      w.addEventListener('statechange', on);
    });
  }, { want: states, limit: limitMs });
}
