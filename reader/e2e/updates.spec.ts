import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { resolve } from 'node:path';
import { mockMessagingBackend } from './messagingBackend';
import { buildReader, startSwapServer, type SwapServer } from './swapServer';
import { ACTIVATION_LIMIT_MS, newestWorkerReaches } from './swWait';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
// One directory per worker: with --repeat-each, several workers build at the same time.
const OUT = resolve(import.meta.dirname, `../e2e-artifacts/swap-${process.env.TEST_PARALLEL_INDEX}`);
const DIR_A = resolve(OUT, 'a');
const DIR_B = resolve(OUT, 'b');

test.describe.configure({ mode: 'serial' });
test.beforeAll(() => {
  test.setTimeout(120_000);
  buildReader(DIR_A, A);
  buildReader(DIR_B, B);
});

let srv: SwapServer;
test.beforeEach(async () => {
  srv = await startSwapServer(DIR_A);
});
test.afterEach(async () => {
  await srv.close();
});

const SHELL = (c: string) => `mecon-reader-shell-${c}`;

async function controlled(page: Page) {
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise((r) => navigator.serviceWorker.addEventListener('controllerchange', r, { once: true }));
    }
  });
}
/**
 * Opens a path and waits for the answer to the page's own check of /version.json. Were a new build deployed before that
 * answer, a tab with nothing at risk would update itself (src/staleShell.ts), which is not what these tests are about.
 */
async function open(page: Page, path: string) {
  const checked = page.waitForResponse((r) => new URL(r.url()).pathname === '/version.json');
  await page.goto(`${srv.url}${path}`);
  await (await checked).finished();
}
/**
 * Gives a test that activates a new version time for it. Chromium can keep the old worker in place for up to
 * ACTIVATION_LIMIT_MS after the tap; until then no tab reloads, and no other tab is told (Issue #312).
 */
const allowActivation = () => test.setTimeout(ACTIVATION_LIMIT_MS + 90_000);
/** Taps the button that activates the new version, and waits for the reload that answers it. */
async function tapAndReload(page: Page, button: string) {
  const reloaded = page.waitForEvent('load', { timeout: ACTIVATION_LIMIT_MS });
  await page.getByRole('button', { name: button }).click();
  await reloaded;
}
const cacheNames = (page: Page) => page.evaluate(async () => (await caches.keys()).sort());
const deployNew = async (page: Page) => {
  srv.deploy(DIR_B);
  await page.evaluate(async () => {
    const reg = await navigator.serviceWorker.getRegistration();
    await reg!.update();
  });
  // update() can resolve while the new worker is still installing; wait for the worker itself to be installed.
  expect(await newestWorkerReaches(page, ['installed'])).toBe('installed');
};
async function openChat(page: Page) {
  await mockMessagingBackend(page);
  await open(page, '/chats');
  await page.getByRole('link', { name: /^Demo Peer/ }).click();
  await expect(page.getByText('Hello from the peer')).toBeVisible();
  await controlled(page);
}
const buildStamp = async (page: Page) => {
  await page.goto(`${page.url().split('/').slice(0, 3).join('/')}/settings/user`);
  return page.locator('.build-stamp').innerText();
};

test('registers, precaches the build, and runs the app shell offline; /api is never cached', async ({ page, context }) => {
  const csp: string[] = [];
  page.on('console', (m) => m.text().includes('Content Security Policy') && csp.push(m.text()));
  await mockMessagingBackend(page);
  await open(page, '/chats');
  await expect(page.getByRole('link', { name: /^Demo Peer/ })).toBeVisible(); // real /api traffic happened
  await controlled(page);
  expect(await cacheNames(page)).toEqual(['mecon-reader-meta', SHELL(A)]);

  // A real, un-mocked API response travels through the page (and the worker, if it wrongly handled it).
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  expect(await page.evaluate(() => fetch('/api/e2e-probe').then((r) => r.json()))).toEqual({ live: true });

  // Never an /api entry in any cache, whatever the page fetched.
  const keys = await page.evaluate(async () => {
    const out: string[] = [];
    for (const n of await caches.keys()) for (const r of await (await caches.open(n)).keys()) out.push(new URL(r.url).pathname);
    return out;
  });
  expect(keys.length).toBeGreaterThan(4);
  expect(keys.filter((k) => k.includes('/api'))).toEqual([]);

  await context.setOffline(true);
  const before = srv.requests.length;
  await page.goto(`${srv.url}/probe/ble`);
  await expect(page.getByRole('heading', { name: 'Bluetooth diagnostics' })).toBeVisible();
  // the shell and its assets came from the worker's cache, not from the server
  expect(srv.requests.slice(before).filter((p) => p !== '/sw.js')).toEqual([]);
  // and the API has no offline fallback: it fails, it is not answered from a cache
  const api = await page.evaluate(() =>
    fetch('/api/reader/v1/session').then(
      (r) => `served:${r.status}`,
      () => 'network-error',
    ),
  );
  expect(api).toBe('network-error');
  expect(csp).toEqual([]);
});

test('a new version waits: banner, no auto-reload, no auto-activation', async ({ page }) => {
  await mockMessagingBackend(page);
  await open(page, '/chats');
  await controlled(page);
  await page.evaluate(() => ((window as unknown as { __marker: number }).__marker = 1));
  await deployNew(page);
  await expect(page.getByRole('status').filter({ hasText: /Update/ })).toContainText('Update available');
  await page.waitForTimeout(1500);
  expect(await page.evaluate(() => (window as unknown as { __marker?: number }).__marker)).toBe(1); // not reloaded
  const state = await page.evaluate(async () => {
    const reg = (await navigator.serviceWorker.getRegistration())!;
    return { waiting: reg.waiting?.state, active: reg.active?.state };
  });
  expect(state).toEqual({ waiting: 'installed', active: 'activated' }); // downloaded, not activated
  expect(await cacheNames(page)).toEqual(['mecon-reader-meta', SHELL(A), SHELL(B)]);
});

test('with nothing at risk one tap activates and the page serves the new commit', async ({ page }) => {
  allowActivation();
  await mockMessagingBackend(page);
  await open(page, '/settings/user');
  await controlled(page);
  await expect(page.locator('.build-stamp')).toHaveText(`Build: ${A.slice(0, 12)}`);
  await deployNew(page);
  await tapAndReload(page, 'Update now'); // no dialog in between: nothing else is tapped
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  await expect(page.locator('.build-stamp')).toHaveText(`Build: ${B.slice(0, 12)}`);
  await controlled(page);
  // the new version booted and is the only open tab: the rollback cache is released
  await expect.poll(() => cacheNames(page)).toEqual(['mecon-reader-meta', SHELL(B)]);
});

test('with a draft, activation needs an explicit confirmation that says what is lost', async ({ page }) => {
  allowActivation();
  await openChat(page);
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill('words I have not sent');
  await deployNew(page);
  await page.evaluate(() => ((window as unknown as { __marker: number }).__marker = 1));
  await page.getByRole('button', { name: 'Update now' }).click();
  const dlg = page.getByRole('alertdialog');
  await expect(dlg).toContainText('1 unsent draft would be lost');
  await expect(dlg).toContainText('Drafts are kept in memory only');
  await expect(dlg).toContainText('Nothing is sent automatically');
  // declining keeps everything
  await page.getByRole('button', { name: 'Not now' }).click();
  await page.waitForTimeout(800);
  expect(await page.evaluate(() => (window as unknown as { __marker?: number }).__marker)).toBe(1);
  await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toHaveValue('words I have not sent');
  expect((await page.evaluate(async () => (await navigator.serviceWorker.getRegistration())!.active?.scriptURL))).toContain('/sw.js');
  expect(await cacheNames(page)).toContain(SHELL(A));
  // confirming activates and reloads once
  await page.getByRole('button', { name: 'Update now' }).click();
  await tapAndReload(page, 'Update anyway');
  expect(await page.evaluate(() => (window as unknown as { __marker?: number }).__marker)).toBeUndefined();
  await controlled(page);
  expect(await buildStamp(page)).toBe(`Build: ${B.slice(0, 12)}`);
  expect(srv.requests.filter((p) => p.startsWith('/api/'))).toEqual([]); // nothing was sent by the page itself either
});

test('an in-flight send attempt also needs confirmation, and is never resent by the update', async ({ page }) => {
  allowActivation();
  const be = await mockMessagingBackend(page);
  await open(page, '/chats');
  await page.getByRole('link', { name: /^Demo Peer/ }).click();
  await controlled(page);
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill('maybe sent');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByText('Queued')).toBeVisible(); // accepted, not final
  const posts = be.posts.length;
  await deployNew(page);
  await page.getByRole('button', { name: 'Update now' }).click();
  await expect(page.getByRole('alertdialog')).toContainText('no final outcome');
  await expect(page.getByRole('alertdialog')).toContainText('will not be sent again');
  await tapAndReload(page, 'Update anyway');
  await page.waitForTimeout(1500);
  expect(be.posts.length).toBe(posts); // exactly the one original POST; no resend during or after the update
});

async function twoTabs(context: BrowserContext) {
  const p1 = await context.newPage();
  const p2 = await context.newPage();
  await mockMessagingBackend(p1);
  await mockMessagingBackend(p2);
  await open(p1, '/chats');
  await controlled(p1);
  await open(p2, '/chats');
  await p2.getByRole('link', { name: /^Demo Peer/ }).click();
  await controlled(p2);
  return { p1, p2 };
}

test('two tabs: updating in one tells the other, which keeps its draft and does not reload', async ({ context }) => {
  allowActivation();
  const { p1, p2 } = await twoTabs(context);
  await p2.getByRole('textbox', { name: 'Message', exact: true }).fill('draft in tab two');
  await p2.evaluate(() => ((window as unknown as { __marker: number }).__marker = 2));
  await deployNew(p1);
  await expect(p1.getByRole('status').filter({ hasText: /Update/ })).toContainText('Update available');
  await expect(p2.getByRole('status').filter({ hasText: /Update/ })).toContainText('Update available');

  const reloaded = p1.waitForEvent('load', { timeout: ACTIVATION_LIMIT_MS });
  await p1.getByRole('button', { name: 'Update now' }).click(); // tab one has nothing at risk
  // Tab two hears of it once the new worker is active ('none': it already is), however long that takes.
  expect(['activated', 'none']).toContain(await newestWorkerReaches(p2, ['activated'], ACTIVATION_LIMIT_MS));
  await expect(p2.getByRole('status').filter({ hasText: /Update/ })).toContainText('Updated in another tab — reload when ready');
  await p2.waitForTimeout(1500);
  expect(await p2.evaluate(() => (window as unknown as { __marker?: number }).__marker)).toBe(2);
  await expect(p2.getByRole('textbox', { name: 'Message', exact: true })).toHaveValue('draft in tab two');

  // the old tab's rollback files are still there while it is open
  expect(await cacheNames(p2)).toContain(SHELL(A));
  await reloaded;

  // reloading the tab with a draft asks first
  await p2.getByRole('button', { name: 'Reload' }).click();
  await expect(p2.getByRole('alertdialog')).toContainText('1 unsent draft would be lost');
  await p2.getByRole('button', { name: 'Not now' }).click();
  expect(await p2.evaluate(() => (window as unknown as { __marker?: number }).__marker)).toBe(2);
  await p2.getByRole('button', { name: 'Reload' }).click();
  await p2.getByRole('button', { name: 'Reload anyway' }).click();
  await p2.waitForFunction(() => (window as unknown as { __marker?: number }).__marker === undefined);
  expect(await buildStamp(p2)).toBe(`Build: ${B.slice(0, 12)}`);
  // Two tabs are open, so the rollback cache is kept (either could still need it)...
  await p2.waitForTimeout(500);
  expect(await cacheNames(p2)).toContain(SHELL(A));
  // ...and released once a new page boots as the only tab.
  await p1.close();
  await p2.reload();
  await expect.poll(() => cacheNames(p2)).toEqual(['mecon-reader-meta', SHELL(B)]);
});
