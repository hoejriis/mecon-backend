import { expect, test, type Page, type Route } from '@playwright/test';
import { fixture } from './backend';

// Channels page against the production build and its CSP, with a route-mocked Backend.
// Every id, name and key is synthetic.

type Json = Record<string, unknown>;
const AS_OF = '2030-01-15T10:00:00Z';
const list = (items: unknown[]) => ({ items, next_cursor: null, as_of: AS_OF });
const CSRF = 'csrf_synthetic_0123456789abcdef';
const SECRET = '9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f';

interface Write {
  method: string;
  path: string;
  csrf: string;
  key: string;
  body: Json | null;
}

async function mockChannels(page: Page, writes: 'available' | 'unavailable') {
  const session = fixture('session-device-user');
  session.capabilities = {
    devices: 'available',
    messaging: 'available',
    send: 'available',
    events: 'unavailable',
    observations: 'unavailable',
    contact_channel_writes: writes,
  };
  const channels: Json[] = [
    { id: 'chan_demo_0001', name: 'Demo Channel', visibility: 'public', hash: '11', can_share: false },
    { id: 'chan_demo_0005', name: 'Ops Channel', visibility: 'private', hash: '5f', can_share: true },
  ];
  const identities = [{ id: 'ident_demo_0001', display_name: 'Demo Companion', public_key_prefix: 'a1b2c3', device_id: 'dev_demo_0001', can_send: true }];
  const calls: Write[] = [];
  const urls: string[] = [];
  const j = (route: Route, status: number, body: unknown) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  const dw = (over: Json = {}) => ({
    id: 'dwr_demo_0003', kind: 'channel_add', identity_id: 'ident_demo_0001', target: { kind: 'channel', id: 'chan_demo_0002' },
    status: 'applied', detail: null, slot: 3, created_at: AS_OF, updated_at: AS_OF, ...over,
  });

  await page.route('**/api/reader/v1/**', async (route) => {
    const req = route.request();
    urls.push(req.url());
    const path = new URL(req.url()).pathname.replace('/api/reader/v1', '');
    const m = req.method();
    if (m === 'GET' && path === '/session') return j(route, 200, session);
    if (m === 'GET' && path === '/health') return j(route, 200, fixture('health'));
    if (m === 'GET' && path === '/devices') return j(route, 200, fixture('devices-one'));
    if (m === 'GET' && path === '/identities') return j(route, 200, list(identities));
    if (m === 'GET' && path === '/channels') return j(route, 200, list(channels));
    if (m === 'GET' && path === '/channel-catalogue') return j(route, 200, fixture('channel-catalogue'));
    if (m === 'GET' && (path === '/conversations' || path === '/contacts')) return j(route, 200, list([]));
    if (m !== 'GET') {
      const h = req.headers();
      const body = req.postData() ? (JSON.parse(req.postData()!) as Json) : null;
      calls.push({ method: m, path, csrf: h['x-csrf-token'] ?? '', key: h['idempotency-key'] ?? '', body });
    }
    if (m === 'POST' && path === '/channels') {
      return j(route, 201, { channel: { id: 'chan_demo_0002', name: 'Quiet Private Channel', visibility: 'private', can_share: false }, device_write: dw() });
    }
    return j(route, 404, { code: 'not_found', message: 'x', request_id: 'r', retryable: false });
  });
  return { calls, urls };
}

test.describe('channels', () => {
  test('join from the catalogue sends CSRF and an Idempotency-Key; a key never reaches a URL or the page', async ({ page }) => {
    const violations: string[] = [];
    page.on('console', (msg) => {
      if (msg.text().includes('Content Security Policy')) violations.push(msg.text());
    });
    const be = await mockChannels(page, 'available');
    await page.goto('/chats/channels');
    await expect(page.getByText('Ops Channel', { exact: true })).toBeVisible();
    await page.getByRole('combobox', { name: 'Channel', exact: true }).selectOption('chan_demo_0002');
    await page.getByRole('button', { name: 'Join channel' }).click();
    await expect(page.getByText('Applied on the Companion.')).toBeVisible();
    await expect(page.getByText(/In slot 3\./)).toBeVisible();
    await expect.poll(() => be.calls.length).toBe(1);
    expect(be.calls[0]).toMatchObject({
      method: 'POST',
      path: '/channels',
      csrf: CSRF,
      body: { identity_id: 'ident_demo_0001', source: { kind: 'catalogue', channel_id: 'chan_demo_0002' } },
    });
    expect(be.calls[0]!.key).toMatch(/^[0-9a-f-]{36}$/);

    await page.getByRole('radio', { name: 'Private channel by name and key' }).check();
    await page.getByLabel('Name', { exact: true }).fill('Private Pals');
    await page.getByLabel('Key (32 hex digits)', { exact: true }).fill(SECRET);
    await page.getByRole('button', { name: 'Add channel' }).click();
    await expect(page.getByText('Add private channel Private Pals on Demo Companion')).toBeVisible();
    await expect.poll(() => be.calls.length).toBe(2); // the row is on the page before the mock has recorded the request
    expect(be.calls[1]!.body).toEqual({ identity_id: 'ident_demo_0001', source: { kind: 'key', name: 'Private Pals', key: SECRET } });
    expect(be.calls[1]!.key).not.toBe(be.calls[0]!.key);
    await expect(page.getByLabel('Key (32 hex digits)', { exact: true })).toHaveValue('');
    expect(await page.content()).not.toContain(SECRET);
    for (const u of be.urls) expect(u).not.toContain(SECRET);
    expect(page.url()).not.toContain(SECRET);
    expect(violations).toEqual([]);
  });

  test('no write control without the capability', async ({ page }) => {
    const be = await mockChannels(page, 'unavailable');
    await page.goto('/chats/channels');
    await expect(page.getByText('Ops Channel', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Share/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^Leave/ })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Add a channel' })).toHaveCount(0);
    expect(be.calls).toEqual([]);
    expect(be.urls.filter((u) => u.includes('/channel-catalogue'))).toEqual([]);
  });
});
