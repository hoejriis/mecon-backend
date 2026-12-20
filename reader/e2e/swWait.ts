import type { Page } from '@playwright/test';

/**
 * Waits until the registration's newest worker (installing, else waiting) reaches one of `states`, or becomes
 * redundant. It listens to the worker's own `statechange` events instead of racing a clock: on a runner shared with
 * mutation shards the browser can take far longer to fetch, install and activate a worker than on an idle machine.
 * Returns the state reached, or 'none' when the registration has no newer worker (it already settled).
 */
export function newestWorkerReaches(page: Page, states: ServiceWorkerState[]): Promise<string> {
  return page.evaluate(async (want) => {
    const reg = await navigator.serviceWorker.getRegistration();
    const w = reg?.installing ?? reg?.waiting ?? null;
    if (!w) return 'none';
    const done = (s: string) => want.includes(s as ServiceWorkerState) || s === 'redundant';
    if (done(w.state)) return w.state;
    return new Promise<string>((resolve) => {
      const on = () => {
        if (!done(w.state)) return;
        w.removeEventListener('statechange', on);
        resolve(w.state);
      };
      w.addEventListener('statechange', on);
    });
  }, states);
}
