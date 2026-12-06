import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { fixture, mockBackend } from './backend';

const DM_FIX = resolve(process.cwd(), '../contracts/device-management/v1/fixtures');
const dmFixture = (name: string) => JSON.parse(readFileSync(resolve(DM_FIX, `${name}.json`), 'utf8'));

const VIEWPORTS = [
  { name: 'phone', width: 390, height: 844 },
  { name: 'tablet', width: 820, height: 1180 },
  { name: 'desktop', width: 1440, height: 900 },
];
const SCHEMES = ['light', 'dark'] as const;

const ops = [
  { operation: 'device.read', allowed: true, availability: 'available' },
  { operation: 'health.read', allowed: true, availability: 'available' },
];
const devCaps = (device_id: string, fleet_id: string, role = 'companion') => ({
  device_id,
  fleet_id,
  role,
  principals: ['fleet_owner'],
  needs_recovery: false,
  operations: ops,
});

/**
 * A Fleet Owner of two fleets, on a Backend that serves the Device Management API with its fleet
 * reads (the list of fleets and each fleet's inventory). Registered after mockBackend, so it wins.
 */
async function fleetOwner(page: Page) {
  const state = await mockBackend(page);
  state.signedIn = true;
  const session = fixture('session-device-user');
  session.capabilities = { ...session.capabilities, fleet: 'available', admin: 'unavailable' };
  await page.route('**/api/reader/v1/session', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(session) }),
  );
  const caps = {
    ...dmFixture('capabilities'),
    caller: { user_id: 'u-owner-a', is_admin: false, owned_fleets: ['fl-a', 'fl-b'] },
    devices: [devCaps('dev-1', 'fl-a'), devCaps('dev-2', 'fl-a', 'repeater'), devCaps('dev-3', 'fl-b', 'repeater')],
  };
  const device = dmFixture('device');
  const [named, unnamed] = dmFixture('fleet-inventory').items;
  const fleets = {
    items: [
      { fleet_id: 'fl-b', name: 'East fleet', device_count: 1, owner_count: 1 },
      { fleet_id: 'fl-a', name: 'North fleet', device_count: 2, owner_count: 1 },
    ],
  };
  const inventory: Record<string, unknown> = {
    'fl-a': { items: [named, unnamed], next_cursor: null },
    'fl-b': { items: [{ ...unnamed, device_id: 'dev-3', fleet_id: 'fl-b', role: 'repeater', battery: null, uptime: null }], next_cursor: null },
  };
  await page.route('**/api/device-management/v1/**', (route) => {
    const path = new URL(route.request().url()).pathname.replace('/api/device-management/v1', '');
    const j = (body: unknown) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (path === '/fleets') return j(fleets);
    const f = /^\/fleets\/(fl-[a-z])\/devices$/.exec(path);
    if (f && inventory[f[1]!]) return j(inventory[f[1]!]);
    if (path === '/capabilities') return j(caps);
    // The device page: the caller's jobs on the device, and a health read followed to its result.
    if (path === '/jobs') return j({ jobs: [] });
    if (path === '/devices/dev-1/reads' && route.request().method() === 'POST') {
      return route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ audit_id: 'aud-1', job: readJob('accepted') }) });
    }
    if (path === '/jobs/job-1') return j(readJob('succeeded'));
    const m = /^\/devices\/(dev-[0-9])$/.exec(path);
    const d = m ? caps.devices.find((x: { device_id: string }) => x.device_id === m[1]) : undefined;
    if (d) return j({ ...device, device_id: d.device_id, fleet_id: d.fleet_id, role: d.role });
    return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ code: 'not_found', message: 'x', request_id: 'r', retryable: false }) });
  });
}

const readJob = (state: string) => ({
  ...dmFixture('read-accepted').job,
  caller_id: 'u-owner-a',
  state,
  ...(state === 'succeeded' ? { outcome: { reason: 'device_final', device_status: 'result', at: 1000030 }, result: { kind: 'health' } } : {}),
});

test('device page: a health read is followed to its result', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await fleetOwner(page);
  await page.goto('/fleet/d/dev-1');
  await expect(page.getByRole('heading', { level: 2, name: 'dev-1' })).toBeVisible();
  const health = page.getByRole('region', { name: 'Health' });
  await health.getByRole('button', { name: 'Read health' }).click();
  await expect(health.getByText(/^Health read job-1: Succeeded at /)).toBeVisible({ timeout: 10_000 });
  await expect(health.getByText(/^Result of .*, as the device reported it\.$/)).toBeVisible();
  await expect(page.getByRole('region', { name: 'Diagnostics' }).getByText('A diagnostics read is not offered to you for this device.')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Audit' }).getByText('An audit read is not offered to you for this device.')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Jobs' }).getByRole('button', { name: 'Read jobs again' })).toBeVisible();
});

for (const vp of VIEWPORTS) {
  test(`fleet inventory at ${vp.width}x${vp.height}`, async ({ page }) => {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await fleetOwner(page);
    await page.goto('/fleet');
    const nav = page.getByRole('navigation', { name: 'Main' });
    await expect(nav.getByRole('link')).toHaveText(['Chats', 'Map', 'Fleet', 'Settings']);
    await expect(page.getByRole('heading', { level: 1, name: 'Fleet' })).toBeVisible();
    const list = page.getByRole('region', { name: 'Devices' });
    await expect(list.getByRole('link')).toHaveCount(3);
    await expect(page.getByRole('combobox', { name: 'Fleet' })).toBeVisible();
    const table = page.getByRole('table');
    if (vp.width >= 900) {
      await expect(table).toBeVisible();
      // From the inventory read: the reported name, and "not reported" for a null.
      await expect(table.getByRole('link', { name: 'Synthetic node one' })).toBeVisible();
      await expect(table.getByText('not reported').first()).toBeVisible();
    } else await expect(table).toBeHidden();

    await list.getByRole('link', { name: /dev-3/ }).click();
    await expect(page.getByRole('heading', { level: 2, name: 'dev-3' })).toBeVisible();
    const back = page.getByRole('link', { name: 'Back to fleet' });
    if (vp.width >= 900) {
      await expect(list).toBeVisible();
      await expect(back).toBeHidden();
    } else {
      await expect(list).toBeHidden();
      await back.click();
      await expect(list).toBeVisible();
    }
  });
}

for (const scheme of SCHEMES) {
  for (const vp of VIEWPORTS) {
    test(`fleet axe: ${scheme} ${vp.name}`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await fleetOwner(page);
      for (const path of ['/fleet', '/fleet/d/dev-1']) {
        await page.goto(path);
        // On a phone or tablet the device page is a drill-down: the list pane, with the Fleet heading, is hidden.
        if (path === '/fleet' || vp.width >= 900) {
          await expect(page.getByRole('heading', { level: 1, name: 'Fleet' })).toBeVisible();
          await expect(page.getByRole('region', { name: 'Devices' }).getByRole('link')).toHaveCount(3);
        }
        if (path !== '/fleet') await expect(page.getByRole('heading', { level: 2, name: 'dev-1' })).toBeVisible();
        const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
        const bad = results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
        expect(bad.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
        await page.screenshot({ path: `e2e-artifacts/${scheme}-${vp.name}-fleet${path === '/fleet' ? '' : '-device'}.png` });
      }
    });
  }
}

test('a Device User reaching /fleet directly is refused', async ({ page }) => {
  const state = await mockBackend(page);
  state.signedIn = true;
  await page.goto('/fleet');
  await expect(page.getByText('Fleet is not available to your account')).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Fleet' })).toHaveCount(0);
});
