import { act, configure } from '@testing-library/react';

// findBy* and waitFor give up after 1 s by default; on a loaded shared runner a passing test needs longer.
// This is only the ceiling a polling assertion may wait: the assertion itself is unchanged.
configure({ asyncUtilTimeout: 5000 });

/**
 * Waits, polling inside `act` about every 20 ms, until `done()` holds; fails with the condition's name after `maxMs`.
 * Use it in place of a fixed sleep before an end-state assertion: a prompt run finishes in milliseconds, a loaded
 * runner gets up to the ceiling. Not for a deliberate timeout (a silent device): those keep their short window.
 */
export async function waitUntil(label: string, done: () => boolean, maxMs = 10_000): Promise<void> {
  const end = Date.now() + maxMs;
  for (;;) {
    if (done()) return;
    if (Date.now() >= end) throw new Error(`Timed out after ${maxMs} ms waiting for: ${label}`);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
  }
}
