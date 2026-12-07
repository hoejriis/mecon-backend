import { expect, test, type Page } from '@playwright/test';
import { fixture } from './backend';

// Web Push in a real browser: the Settings panel appears only when the Backend serves Web Push, reads the
// subscriptions and preferences, and a preference change is sent with the revision it read. Subscribing itself needs
// the browser vendor's push service, which a headless run cannot reach, so the permission step is checked up to the
// browser's answer.
async function backend(page: Page, webPush: 'available' | 'unavailable') {
  const seen: Array<{ method: string; path: string; body: string | null; csrf: string | undefined }> = [];
  const session = fixture('session-device-user');
  session.capabilities = { ...session.capabilities, web_push: webPush };
  const j = (status: number, body: unknown) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
  let prefs = { direct: true, channels: false, muted_conversation_ids: [] as string[], revision: 2 };
  await page.route('**/api/reader/v1/**', async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname.replace('/api/reader/v1', '');
    seen.push({ method: req.method(), path, body: req.postData(), csrf: req.headers()['x-csrf-token'] });
    if (req.method() === 'GET' && path === '/session') return route.fulfill(j(200, session));
    if (req.method() === 'GET' && path === '/devices') return route.fulfill(j(200, fixture('devices-one')));
    if (req.method() === 'GET' && path === '/health') return route.fulfill(j(200, fixture('health')));
    if (req.method() === 'GET' && path === '/push/subscriptions') return route.fulfill(j(200, { items: [], next_cursor: null, as_of: '2030-01-01T00:00:00Z' }));
    if (req.method() === 'GET' && path === '/push/preferences') return route.fulfill(j(200, prefs));
    if (req.method() === 'GET' && path === '/push/key') return route.fulfill(j(200, fixture('push-key')));
    if (req.method() === 'PATCH' && path === '/push/preferences') {
      const body = JSON.parse(req.postData() ?? '{}');
      prefs = { ...prefs, ...body, revision: prefs.revision + 1 };
      delete (prefs as Record<string, unknown>).expected_revision;
      return route.fulfill(j(200, prefs));
    }
    return route.fulfill(j(404, { code: 'not_found', message: 'x', request_id: 'r', retryable: false }));
  });
  return seen;
}

test('the Notifications panel reads the settings and changes a preference with its revision', async ({ page }) => {
  const seen = await backend(page, 'available');
  await page.goto('/settings/app');
  await expect(page.getByRole('heading', { name: 'Notifications' })).toBeVisible();
  await expect(page.getByRole('checkbox', { name: 'Direct messages' })).toBeChecked();
  // The box shows the Backend's value, so it turns checked only once the change is answered and read back.
  await page.getByRole('checkbox', { name: 'Channel messages' }).click();
  await expect(page.getByRole('checkbox', { name: 'Channel messages' })).toBeChecked();
  const patch = seen.find((s) => s.method === 'PATCH' && s.path === '/push/preferences');
  expect(JSON.parse(patch!.body!)).toEqual({ channels: true, expected_revision: 2 });
  expect(patch!.csrf).toBeTruthy();
  await page.screenshot({ path: 'e2e-artifacts/push-settings.png', fullPage: true });
});

test('turning notifications on stops at a refused permission and registers nothing', async ({ page }) => {
  const seen = await backend(page, 'available');
  await page.goto('/settings/app');
  const on = page.getByRole('button', { name: 'Turn on notifications' });
  const blocked = page.getByText('Notifications are blocked for this site');
  await expect(on.or(blocked)).toBeVisible();
  if (await on.isVisible()) {
    await on.click();
    await expect(page.getByText(/not allowed|blocked|not available/)).toBeVisible();
  }
  expect(seen.some((s) => s.method === 'POST' && s.path === '/push/subscriptions')).toBe(false);
});

test('no panel and no push request when the Backend does not serve Web Push', async ({ page }) => {
  const seen = await backend(page, 'unavailable');
  await page.goto('/settings/app');
  await expect(page.getByRole('heading', { name: 'App Settings' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Notifications' })).toHaveCount(0);
  expect(seen.some((s) => s.path.startsWith('/push'))).toBe(false);
});
