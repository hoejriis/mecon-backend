import { expect, test, type Page, type Route } from '@playwright/test';
import { fixture } from './backend';

// Contacts page against the production build and its CSP, with a route-mocked Backend.
// Every id, name and key is synthetic.

type Json = Record<string, unknown>;
const AS_OF = '2030-01-15T10:00:00Z';
const list = (items: unknown[]) => ({ items, next_cursor: null, as_of: AS_OF });
const CSRF = 'csrf_synthetic_0123456789abcdef';

interface Patch {
  id: string;
  csrf: string;
  body: Json;
}

const PAGE_CAP = 200;

async function mockContacts(page: Page, writes: 'available' | 'unavailable', extra = 0) {
  const session = fixture('session-device-user');
  session.capabilities = {
    devices: 'available',
    messaging: 'available',
    send: 'available',
    events: 'unavailable',
    observations: 'unavailable',
    contact_channel_writes: writes,
  };
  const contacts: Json[] = [
    { id: 'contact_demo_0001', display_name: 'Demo Peer', public_key_prefix: 'a1a1a1', kind: 'companion', favourite: false, label: null, revision: 2, last_heard_at: AS_OF },
  ];
  // `extra` more contacts, so the caller sees more than the Reader's cap; the first of them is a favourite.
  for (let i = 0; i < extra; i++) {
    contacts.push({ id: `contact_bulk_${i}`, display_name: `Bulk ${i}`, public_key_prefix: `b${String(i).padStart(5, '0')}`, kind: 'companion', favourite: i === 5, label: null, revision: 0, last_heard_at: AS_OF });
  }
  const identities = [{ id: 'ident_demo_0001', display_name: 'Demo Companion', public_key_prefix: 'a1b2c3', device_id: 'dev_demo_0001', can_send: true }];
  const patches: Patch[] = [];
  const writeCalls: string[] = [];
  const j = (route: Route, status: number, body: unknown) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

  await page.route('**/api/reader/v1/**', async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname.replace('/api/reader/v1', '');
    const m = req.method();
    if (m === 'GET' && path === '/session') return j(route, 200, session);
    if (m === 'GET' && path === '/health') return j(route, 200, fixture('health'));
    if (m === 'GET' && path === '/devices') return j(route, 200, fixture('devices-one'));
    if (m === 'GET' && path === '/identities') return j(route, 200, list(identities));
    if (m === 'GET' && path === '/contacts') {
      const q = new URL(req.url()).searchParams;
      const from = Number(q.get('cursor') ?? '0');
      const size = Math.min(Number(q.get('limit') ?? PAGE_CAP), PAGE_CAP);
      const next = from + size < contacts.length ? String(from + size) : null;
      return j(route, 200, { items: contacts.slice(from, from + size), next_cursor: next, as_of: AS_OF });
    }
    const dw = (kind: string, target: string) => ({ id: `dw_${kind}`, kind, identity_id: 'ident_demo_0001', target: { kind: 'contact', id: target }, status: 'applied', detail: null, slot: 3, created_at: AS_OF, updated_at: AS_OF });
    if (m === 'POST' && path === '/contacts') {
      writeCalls.push(`${m} ${path}`);
      const body = JSON.parse(req.postData() ?? '{}') as { source: { public_key: string; name: string } };
      // Appended after every listed contact: beyond the Reader's page cap.
      const c: Json = { id: 'contact_added_1', display_name: body.source.name, public_key_prefix: body.source.public_key.slice(0, 6), kind: 'companion', favourite: false, label: null, revision: 0, last_heard_at: null };
      contacts.push(c);
      return j(route, 201, { contact: c, device_write: dw('contact_add', 'contact_added_1') });
    }
    const dm = /^\/contacts\/([^/]+)$/.exec(path);
    if (m === 'DELETE' && dm) {
      writeCalls.push(`${m} ${path}`);
      const id = decodeURIComponent(dm[1]!);
      const at = contacts.findIndex((x) => x.id === id);
      if (at >= 0) contacts.splice(at, 1);
      return j(route, 200, { contact: null, device_write: dw('contact_remove', id) });
    }
    if (m === 'GET' && (path === '/conversations' || path === '/channels')) return j(route, 200, list([]));
    if (m !== 'GET') writeCalls.push(`${m} ${path}`);
    const pm = /^\/contacts\/([^/]+)$/.exec(path);
    if (m === 'PATCH' && pm) {
      const id = decodeURIComponent(pm[1]!);
      const body = JSON.parse(req.postData() ?? '{}') as Json;
      patches.push({ id, csrf: req.headers()['x-csrf-token'] ?? '', body });
      const c = contacts.find((x) => x.id === id)!;
      if (body.expected_revision !== c.revision) {
        return j(route, 409, { code: 'revision_conflict', message: 'The contact changed since you read it.', request_id: 'r', retryable: false });
      }
      if ('favourite' in body) c.favourite = body.favourite;
      if ('label' in body) c.label = body.label;
      c.revision = (c.revision as number) + 1;
      return j(route, 200, c);
    }
    return j(route, 404, { code: 'not_found', message: 'x', request_id: 'r', retryable: false });
  });
  return { patches, writeCalls };
}

test.describe('contacts', () => {
  test('favourite and label PATCHes carry the revision and the CSRF token', async ({ page }) => {
    const violations: string[] = [];
    page.on('console', (msg) => {
      if (msg.text().includes('Content Security Policy')) violations.push(msg.text());
    });
    const be = await mockContacts(page, 'available');
    await page.goto('/chats/contacts');
    const star = page.getByRole('button', { name: 'Favourite Demo Peer' });
    await expect(star).toHaveAttribute('aria-pressed', 'false');
    await star.click();
    await expect(star).toHaveAttribute('aria-pressed', 'true');
    expect(be.patches[0]).toEqual({ id: 'contact_demo_0001', csrf: CSRF, body: { favourite: true, expected_revision: 2 } });

    await page.getByRole('button', { name: 'Rename' }).click();
    await page.getByLabel('Your label for Demo Peer').fill('My peer');
    await page.getByRole('button', { name: 'Save label' }).click();
    await expect(page.getByText('My peer', { exact: true })).toBeVisible();
    await expect(page.getByText(/Advertises as Demo Peer/)).toBeVisible();
    expect(be.patches[1]).toEqual({ id: 'contact_demo_0001', csrf: CSRF, body: { label: 'My peer', expected_revision: 3 } });
    expect(be.writeCalls).toEqual(['PATCH /contacts/contact_demo_0001', 'PATCH /contacts/contact_demo_0001']);
    expect(violations).toEqual([]);
  });

  test('no write control without the capability', async ({ page }) => {
    const be = await mockContacts(page, 'unavailable');
    await page.goto('/chats/contacts');
    await expect(page.getByText('Demo Peer', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /Favourite/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Rename' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Remove' })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Add a contact' })).toHaveCount(0);
    expect(be.writeCalls).toEqual([]);
  });

  async function addPal(page: Page) {
    const key = 'ab'.repeat(32);
    await page.getByRole('radio', { name: 'Public key' }).check();
    await page.getByLabel('Public key (64 hex digits)').fill(key);
    await page.getByLabel('Name', { exact: true }).fill('Added Pal');
    await page.getByRole('button', { name: 'Add contact' }).click();
  }

  // The 2,000-row checks only: the list, the notice, and an added contact past the cap. The write flow after the add is
  // the next test, on a small list, so neither carries the other's re-renders of 2,000 rows.
  test('past the page cap: the notice shows, favourites sort first, and an added contact is listed', async ({ page }) => {
    // 2,000 rendered rows, each step filtering all rows by text: on a loaded shared runner the unsplit test outlived
    // even three times the 30 s default. A prompt run still ends in seconds.
    test.setTimeout(240_000);
    await mockContacts(page, 'available', 2100);
    await page.goto('/chats/contacts');
    const rows = page.getByTestId('contact');
    await expect(rows).toHaveCount(2000);
    await expect(page.getByTestId('contacts-truncated')).toHaveText(
      'Showing the first 2,000 contacts. Your own contacts and the ones you add are listed first.',
    );
    // The favourite loaded sixth comes ahead of the demo peer and the others.
    await expect(rows.first()).toContainText('Bulk 5');

    await addPal(page);

    const added = rows.filter({ hasText: 'Added Pal' });
    await expect(added).toHaveCount(1);
    // Past the cap on the Backend, so the list never carried it; it is still shown, and the notice stays.
    await expect(rows).toHaveCount(2001);
    await expect(page.getByTestId('contacts-truncated')).toBeVisible();

    // Past the cap no page carries the added contact, so it is listed ahead of the loaded ones: favourited, it leads
    // the favourites, ahead of the loaded one (one write on the 2,000 rows; the rest of the flow is the next test).
    await added.getByRole('button', { name: 'Favourite Added Pal' }).click();
    // The click re-sorts and re-renders all 2,000 rows: on a loaded runner that alone has outlived the 20 s expect default,
    // so these checks get the same allowance as the test's other 2,000-row steps.
    const rerender = { timeout: 90_000 };
    await expect(page.getByRole('button', { name: 'Favourite Added Pal' })).toHaveAttribute('aria-pressed', 'true', rerender);
    await expect(rows.nth(0)).toContainText('Added Pal', rerender);
    await expect(rows.nth(1)).toContainText('Bulk 5', rerender);
  });

  test('an added contact can be favourited, labelled and removed', async ({ page }) => {
    // A small list (the demo peer, ten others, the sixth of them a favourite): the write flow does not need 2,000 rows.
    const be = await mockContacts(page, 'available', 10);
    await page.goto('/chats/contacts');
    const rows = page.getByTestId('contact');
    await expect(rows).toHaveCount(11);
    await expect(rows.first()).toContainText('Bulk 5');

    await addPal(page);

    const added = rows.filter({ hasText: 'Added Pal' });
    await expect(added).toHaveCount(1);
    await expect(rows).toHaveCount(12);

    await added.getByRole('button', { name: 'Favourite Added Pal' }).click();
    await expect(page.getByRole('button', { name: 'Favourite Added Pal' })).toHaveAttribute('aria-pressed', 'true');
    expect(be.patches[0]).toEqual({ id: 'contact_added_1', csrf: CSRF, body: { favourite: true, expected_revision: 0 } });
    // Under the cap the page carries the added contact, so the favourites keep the Backend's order.
    await expect(rows.nth(0)).toContainText('Bulk 5');
    await expect(rows.nth(1)).toContainText('Added Pal');

    await rows.filter({ hasText: 'Added Pal' }).getByRole('button', { name: 'Rename' }).click();
    await page.getByLabel('Your label for Added Pal').fill('Pal');
    await page.getByRole('button', { name: 'Save label' }).click();
    await expect(rows.filter({ hasText: 'Advertises as Added Pal' })).toHaveCount(1);
    expect(be.patches[1]).toEqual({ id: 'contact_added_1', csrf: CSRF, body: { label: 'Pal', expected_revision: 1 } });

    await rows.filter({ hasText: 'Advertises as Added Pal' }).getByRole('button', { name: 'Remove' }).click();
    await page.getByRole('button', { name: 'Remove from Demo Companion' }).click();
    await expect(rows.filter({ hasText: 'Added Pal' })).toHaveCount(0);
    expect(be.writeCalls).toContain('DELETE /contacts/contact_added_1');
  });
});
