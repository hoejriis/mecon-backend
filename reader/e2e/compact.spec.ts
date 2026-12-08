import { expect, test, type Locator } from '@playwright/test';
import { fixture, mockBackend } from './backend';
import { mockMessagingBackend } from './messagingBackend';

// Compact rows (Issue #182, UX-25): at phone width a long name stays on one line, truncated with an ellipsis, and the
// row is no taller than one line plus its padding and border (or the 44 px tap minimum, whichever is more).
const PHONE = { width: 390, height: 844 };
const LONG = 'A synthetic name that is far too long to fit on a single phone-width row of the list';

/** The row's height and what one line plus its padding and border would be; the name's widths; whether it fits the page. */
async function measure(row: Locator, name: Locator) {
  const r = await row.evaluate((el) => {
    const cs = getComputedStyle(el);
    const px = (v: string) => parseFloat(v) || 0;
    const chrome = px(cs.paddingTop) + px(cs.paddingBottom) + px(cs.borderTopWidth) + px(cs.borderBottomWidth);
    const rect = el.getBoundingClientRect();
    return { height: rect.height, right: rect.right, chrome, minHeight: px(cs.minHeight) };
  });
  const n = await name.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      line: parseFloat(cs.lineHeight), height: el.getBoundingClientRect().height, scroll: el.scrollWidth, client: el.clientWidth, text: el.textContent,
      clipped: cs.overflowX === 'hidden' && cs.textOverflow === 'ellipsis',
    };
  });
  return { ...r, ...n, oneLine: Math.max(r.minHeight, n.line + r.chrome) };
}

test.describe('compact rows at phone width', () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize(PHONE);
  });

  test('a long conversation title stays on one line, truncated, with its time and unread count beside it', async ({ page }) => {
    await mockMessagingBackend(page, { longTitle: LONG });
    await page.goto('/chats');
    const row = page.getByRole('link', { name: new RegExp(LONG) });
    await expect(row).toBeVisible();
    const m = await measure(row, row.locator('.row-title'));
    expect(m.text).toBe(LONG); // the whole title is in the document
    expect(m.height).toBeLessThanOrEqual(m.line * 1.5); // the name itself is one line
    expect(await row.evaluate((el) => el.getBoundingClientRect().height)).toBeLessThanOrEqual(m.oneLine + 1);
    expect(m.scroll).toBeGreaterThan(m.client); // and it is cut, not wrapped
    expect(m.clipped).toBe(true); // with an ellipsis, not spilling over what is beside it
    expect(m.right).toBeLessThanOrEqual(PHONE.width); // the row does not widen the page
    await expect(row.locator('.row-meta')).toBeVisible();
    await expect(row.locator('.conv-unread')).toBeVisible();
  });

  test('a long device name in Device Settings stays on one line, truncated, with its state beside it', async ({ page }) => {
    const state = await mockBackend(page);
    state.signedIn = true;
    const devices = fixture('devices-one');
    devices.items[0].label = LONG;
    // Registered after mockBackend's own handler, so it answers first.
    await page.route('**/api/reader/v1/devices', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(devices) }));
    await page.goto('/settings/devices');
    const line = page.locator('.device-row .row-line').first();
    await expect(line).toBeVisible();
    const m = await measure(line, line.locator('.row-title'));
    expect(m.text).toBe(LONG);
    expect(m.height).toBeLessThanOrEqual(m.line * 1.5);
    expect(await line.evaluate((el) => el.getBoundingClientRect().height)).toBeLessThanOrEqual(m.oneLine + 1);
    expect(m.scroll).toBeGreaterThan(m.client);
    expect(m.clipped).toBe(true);
    expect(m.right).toBeLessThanOrEqual(PHONE.width);
    await expect(line.locator('.row-meta')).toContainText('battery 82%');
  });
});
