import { createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { fixture, mockBackend } from './backend';
import { installUsbSim } from './usbSim';

const DM_FIX = resolve(process.cwd(), '../contracts/device-management/v1/fixtures');
const dmFixture = (name: string) => JSON.parse(readFileSync(resolve(DM_FIX, `${name}.json`), 'utf8'));

/** The device's binding as the contract defines it: 'MECON-DEVID-v1', 0x00, the device id, the node key and the nonce's ASCII bytes, signed by the node key. */
function signedForNonce(d: { device_uid: string; node_key: string; device_id_sig_nonce: string }, nonce: string): boolean {
  const msg = Buffer.concat([Buffer.from('MECON-DEVID-v1', 'ascii'), Buffer.from([0]), Buffer.from(d.device_uid, 'hex'), Buffer.from(d.node_key, 'hex'), Buffer.from(nonce, 'ascii')]);
  const pub = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(d.node_key, 'hex')]), format: 'der', type: 'spki' });
  return verify(null, msg, pub, Buffer.from(d.device_id_sig_nonce, 'base64'));
}

const VIEWPORTS = [
  { name: 'phone', width: 390, height: 844 },
  { name: 'tablet', width: 820, height: 1180 },
  { name: 'desktop', width: 1440, height: 900 },
];
const SCHEMES = ['light', 'dark'] as const;

const ops = [
  { operation: 'device.read', allowed: true, availability: 'available' },
  { operation: 'health.read', allowed: true, availability: 'available' },
  { operation: 'releases.list', allowed: true, availability: 'available' },
  { operation: 'firmware.update', allowed: true, availability: 'available' },
  { operation: 'device.assign', allowed: true, availability: 'available' },
  { operation: 'device.unassign', allowed: true, availability: 'available' },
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
    // The device page's changes: an update chosen from the releases, previewed, applied and followed.
    if (path === '/devices/dev-1/releases') return j(dmFixture('releases'));
    if (path === '/devices/dev-1/previews' && route.request().method() === 'POST') return j(dmFixture('preview-update'));
    if (path === '/previews/prv-1/apply' && route.request().method() === 'POST') {
      return route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ ...dmFixture('apply-result'), job: updateJob('accepted', 'queued') }) });
    }
    if (path === '/jobs/job-2') return j(updateJob('succeeded', 'confirmed'));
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

const updateJob = (state: string, phase: string) => ({
  ...dmFixture('job-update-running'),
  id: 'job-2',
  state,
  progress: { phase, percent: null },
  update: { ...dmFixture('job-update-running').update, phase, percent: null },
  outcome: state === 'succeeded' ? { reason: 'device_final', device_status: null, at: 1000030 } : null,
});

test('device page: an update is chosen from the newer releases, previewed, confirmed, applied once and followed to the hello', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await fleetOwner(page);
  let applies = 0;
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().endsWith('/previews/prv-1/apply')) applies++;
  });
  await page.goto('/fleet/d/dev-1');
  const fw = page.getByRole('region', { name: 'Firmware update' });
  await fw.getByRole('button', { name: 'Show the releases' }).click();
  await expect(fw.getByRole('radio')).toHaveCount(2);
  await fw.getByRole('radio', { name: /^0\.3\.21/ }).check();
  await fw.getByRole('button', { name: 'Preview the update' }).click();
  await expect(fw.getByRole('list', { name: 'What changes' })).toContainText('0.3.21');
  expect(applies).toBe(0);
  await fw.getByRole('button', { name: 'Apply the update' }).click();
  await expect(fw.getByText("Updated: the device's hello names 0.3.21.")).toBeVisible({ timeout: 10_000 });
  expect(applies).toBe(1);
  await expect(page.getByRole('region', { name: 'Jobs' }).getByText('Firmware update job-2')).toBeVisible();
  // The device is assigned: an unassignment is offered, an assignment is not.
  const assignment = page.getByRole('region', { name: 'Assignment' });
  await expect(assignment.getByRole('button', { name: 'Preview the unassignment' })).toBeVisible();
  await expect(assignment.getByRole('button', { name: 'Preview the assignment' })).toHaveCount(0);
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

// Add Device and Fleet actions live in the overview. Beside the list (wide) it is already shown; on a phone it is opened
// from the list's "Add device and fleet actions" entry (Issue #306). These tests run at both.
const OVERVIEW_VIEWPORTS = [
  { name: 'wide', width: 1440, height: 900 },
  { name: 'phone', width: 390, height: 844 },
];
function overviewTest(title: string, body: (args: { page: import('@playwright/test').Page; openOverview: () => Promise<void> }) => Promise<void>) {
  for (const vp of OVERVIEW_VIEWPORTS) {
    test(`${title} (${vp.name})`, async ({ page }) => {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      const openOverview = async () => {
        await page.getByRole('combobox', { name: 'Fleet' }).selectOption('fl-a');
        if (vp.width < 900) {
          await page.getByRole('link', { name: 'Add device and fleet actions' }).click();
          await expect(page.getByRole('link', { name: 'Back to fleet' })).toBeVisible();
        } else {
          await expect(page.getByRole('link', { name: 'Add device and fleet actions' })).toBeHidden();
        }
      };
      await body({ page, openOverview });
    });
  }
}

overviewTest('add device: an enrolment is opened once for the chosen fleet, and only the transport the browser has and the driver supports is offered', async ({ page, openOverview }) => {
  // The browser has Web Serial and no Web Bluetooth; the transport itself is not run here.
  await page.addInitScript(() => {
    delete (Navigator.prototype as unknown as Record<string, unknown>).bluetooth;
    Object.defineProperty(navigator, 'serial', { value: {}, configurable: true });
  });
  await fleetOwner(page);
  const opened: string[] = [];
  await page.route('**/api/device-management/v1/fleets/fl-a/enrolments', (route) => {
    // As a Backend that follows the contract: no Idempotency-Key is a 400 (the production Reader was refused so).
    const key = route.request().headers()['idempotency-key'] ?? '';
    if (key.length < 1 || key.length > 64) return route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ code: 'bad_request', message: 'An Idempotency-Key of 1 to 64 characters is required.', request_id: 'r', retryable: false }) });
    const asked = route.request().postData() ?? '';
    opened.push(asked);
    // The Backend opens the enrolment for the role asked for.
    const body = { ...dmFixture('enrolment-open'), role: (JSON.parse(asked) as { role: string }).role };
    return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.goto('/fleet');
  await openOverview();
  const add = page.getByRole('region', { name: 'Add device' });
  await add.getByRole('radio', { name: 'Repeater' }).check();
  await add.getByRole('button', { name: 'Open an enrolment' }).click();
  await expect(add.getByText(/Enrolment enr-1 is open for a Repeater/)).toBeVisible();
  expect(opened).toEqual([JSON.stringify({ role: 'repeater' })]);
  await expect(add.getByRole('list', { name: 'Transports of this browser' })).toContainText('This browser has no Web Bluetooth');
  await expect(add.getByRole('button', { name: 'Connect over USB cable' })).toHaveCount(1);
  await expect(add.getByRole('button', { name: /Bluetooth/ })).toHaveCount(0);
  await expect(add.getByText(/not shown/)).toBeVisible();
});

overviewTest('add device: a simulated device on a simulated USB cable is enrolled, and shown added only after the Backend confirms', async ({ page, openOverview }) => {
  await installUsbSim(page, { device: 'enrol' });
  await fleetOwner(page);
  const open = dmFixture('enrolment-open');
  const bound = dmFixture('enrolment-bound');
  // The simulated device's own key (the firmware's public `device node` test key), no steps before the provisioning.
  const NODE_KEY = 'c78ad1f42ff649e780aaa83b3c9eb160e670f133c93109594335b9069f5b46fe';
  bound.provisioning.before = [];
  bound.provisioning.deployment.node_public_key = NODE_KEY;
  bound.provisioning.deployment_text = JSON.stringify({ ...JSON.parse(bound.provisioning.deployment_text), node_public_key: NODE_KEY });
  const seen: Record<string, string> = {};
  const fulfil = (route: import('@playwright/test').Route, status: number, body: unknown) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  await page.route('**/api/device-management/v1/fleets/fl-a/enrolments', (route) => fulfil(route, 201, open));
  await page.route('**/api/device-management/v1/enrolments/enr-1/bind', (route) => {
    seen.bind = route.request().postData() ?? '';
    return fulfil(route, 200, bound);
  });
  await page.route('**/api/device-management/v1/enrolments/enr-1/confirm', (route) => {
    seen.confirm = route.request().postData() ?? '';
    return fulfil(route, 200, dmFixture('enrolment-completed'));
  });
  await page.goto('/fleet');
  await openOverview();
  const add = page.getByRole('region', { name: 'Add device' });
  await add.getByRole('button', { name: 'Open an enrolment' }).click();
  await add.getByRole('button', { name: 'Connect over USB cable' }).click();
  await expect(add.getByText(/^Added: the Backend confirmed/)).toBeVisible({ timeout: 20000 });
  expect(JSON.parse(seen.bind!)).toMatchObject({ connection: { transport: 'usb' }, device: { node_key: NODE_KEY, deployment_state: 'none' } });
  expect(JSON.parse(seen.confirm!)).toMatchObject({ outcome: 'provisioned' });
  await expect(page.getByText(open.binding_nonce)).toHaveCount(0);
});

overviewTest("add device: a simulated board with Wi-Fi is given the person's Wi-Fi first, and the password is not kept in the page", async ({ page, openOverview }) => {
  // The simulated device answers config.schema with the firmware's recorded pages of a Companion build with Wi-Fi.
  await installUsbSim(page, { device: 'enrol', options: { schema: 'wifi-companion' } });
  await fleetOwner(page);
  const open = dmFixture('enrolment-open');
  const bound = dmFixture('enrolment-bound');
  const NODE_KEY = 'c78ad1f42ff649e780aaa83b3c9eb160e670f133c93109594335b9069f5b46fe';
  const PWD = 'synthetic-wifi-secret-e2e';
  bound.provisioning.before = [];
  bound.provisioning.deployment.node_public_key = NODE_KEY;
  bound.provisioning.deployment_text = JSON.stringify({ ...JSON.parse(bound.provisioning.deployment_text), node_public_key: NODE_KEY });
  const bodies: string[] = [];
  const fulfil = (route: import('@playwright/test').Route, status: number, body: unknown) => {
    bodies.push(route.request().postData() ?? '');
    return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  };
  await page.route('**/api/device-management/v1/fleets/fl-a/enrolments', (route) => fulfil(route, 201, open));
  await page.route('**/api/device-management/v1/enrolments/enr-1/bind', (route) => fulfil(route, 200, bound));
  await page.route('**/api/device-management/v1/enrolments/enr-1/confirm', (route) => fulfil(route, 200, dmFixture('enrolment-completed')));
  await page.goto('/fleet');
  await openOverview();
  const add = page.getByRole('region', { name: 'Add device' });
  await add.getByRole('button', { name: 'Open an enrolment' }).click();
  await add.getByRole('button', { name: 'Connect over USB cable' }).click();
  await expect(add.getByRole('group', { name: 'Wi-Fi for this device' })).toBeVisible({ timeout: 20000 });
  await add.getByLabel('Network name').fill('synthetic-net');
  await add.getByLabel('Password').fill(PWD);
  await add.getByRole('button', { name: 'Continue with this Wi-Fi' }).click();
  await expect(add.getByText(/^Added: the Backend confirmed/)).toBeVisible({ timeout: 20000 });
  type P = { __peer: { received: Array<{ op: string; args?: { set?: Record<string, unknown> } }> } };
  const writes = await page.evaluate(() => (window as unknown as P).__peer.received.filter((e) => e.op !== 'config.schema').map((e) => ({ op: e.op, keys: Object.keys(e.args?.set ?? {}) })));
  expect(writes).toEqual([
    { op: 'hello', keys: [] },
    { op: 'deployment.get', keys: [] },
    { op: 'config.apply', keys: ['wifi.profile.0.ssid', 'wifi.profile.0.pwd'] },
    { op: 'deployment.provision', keys: [] },
  ]);
  for (const b of bodies) expect(b).not.toContain(PWD);
  expect(await page.content()).not.toContain(PWD);
  expect(page.url()).not.toContain(PWD);
});

test('enrolment by another account: the Fleet Owner opens it for a Device User, who completes it on their own Reader with a simulated device on a simulated USB cable', async ({ browser }) => {
  // One Backend for both Readers, as the contract has it (Issue #482): the owner's create opens the enrolment for u-user-4,
  // the enrolee's job list shows it, the enrolee's own read carries the nonce while it is open, and only the enrolee binds and confirms.
  const open = dmFixture('enrolment-open');
  const NONCE: string = open.binding_nonce;
  const NODE_KEY = 'c78ad1f42ff649e780aaa83b3c9eb160e670f133c93109594335b9069f5b46fe';
  const bound = dmFixture('enrolment-bound');
  bound.provisioning.before = [];
  bound.provisioning.deployment.node_public_key = NODE_KEY;
  bound.provisioning.deployment_text = JSON.stringify({ ...JSON.parse(bound.provisioning.deployment_text), node_public_key: NODE_KEY });
  const world = { state: null as null | 'open' | 'bound' | 'completed', creates: [] as unknown[], reads: [] as Array<{ by: string; nonce: unknown }>, binds: [] as Array<{ by: string; body: Record<string, unknown> }>, confirms: [] as string[] };
  const job = () => ({ ...open.job, args: { role: 'companion', enrolee_id: 'u-user-4' }, state: world.state === 'open' ? 'accepted' : world.state === 'bound' ? 'dispatched' : 'succeeded' });
  const record = () => ({ ...open, enrolee_id: 'u-user-4', state: world.state, device_id: world.state === 'open' ? null : 'dev-101', job: job() });
  const fulfil = (route: import('@playwright/test').Route, status: number, body: unknown) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  const notFound = (route: import('@playwright/test').Route) => fulfil(route, 404, { code: 'not_found', message: 'Not found.', request_id: 'r', retryable: false });

  // The Fleet Owner's Reader.
  const ownerCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const owner = await ownerCtx.newPage();
  await fleetOwner(owner);
  await owner.route('**/api/device-management/v1/fleets/fl-a/enrolments', (route) => {
    const body = JSON.parse(route.request().postData() ?? '{}');
    world.creates.push(body);
    if (body.assign_to !== 'u-user-4' || world.state !== null) return fulfil(route, 409, { code: 'invalid_value', message: 'x', request_id: 'r', retryable: false });
    world.state = 'open';
    return fulfil(route, 201, { ...record(), audit_id: 'aud-1' });
  });
  // The opener does not bind or confirm an enrolment that names another account.
  await owner.route('**/api/device-management/v1/enrolments/**', (route) => {
    if (route.request().method() === 'POST') world.binds.push({ by: 'owner', body: {} });
    return notFound(route);
  });
  await owner.goto('/fleet');
  await owner.getByRole('combobox', { name: 'Fleet' }).selectOption('fl-a');
  const add = owner.getByRole('region', { name: 'Add device' });
  await add.getByRole('textbox', { name: 'Account that is to have it' }).fill('u-user-4');
  await add.getByRole('button', { name: 'Open an enrolment' }).click();
  await expect(add.getByText(/Enrolment enr-1 is open for a Companion of account u-user-4/)).toBeVisible();

  // The Device User's Reader, with the device on its cable.
  const userCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const user = await userCtx.newPage();
  await installUsbSim(user, { device: 'enrol' });
  const state = await mockBackend(user);
  state.signedIn = true;
  await user.route('**/api/device-management/v1/**', (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname.replace('/api/device-management/v1', '');
    if (path === '/capabilities') return fulfil(route, 200, { ...dmFixture('capabilities'), caller: { user_id: 'u-user-4', is_admin: false, owned_fleets: [] }, devices: [] });
    if (path === '/jobs') return fulfil(route, 200, { jobs: world.state ? [job()] : [] });
    if (path === '/jobs/job-1') return fulfil(route, 200, job());
    if (path === '/enrolments/enr-1' && req.method() === 'GET') {
      const { job: _j, ...rest } = record();
      void _j;
      const read = { ...rest, assignee_id: 'u-user-4', binding_nonce: world.state === 'open' ? NONCE : null };
      world.reads.push({ by: 'user', nonce: read.binding_nonce });
      return fulfil(route, 200, read);
    }
    if (path === '/enrolments/enr-1/bind' && req.method() === 'POST') {
      const body = JSON.parse(req.postData() ?? '{}');
      world.binds.push({ by: 'user', body });
      // As the Backend does (dm-enrol-binding): the device's Ed25519 signature over its id, its node key and this enrolment's nonce.
      if (world.state !== 'open' || body.binding_nonce !== NONCE || !signedForNonce(body.device, NONCE)) return fulfil(route, 422, { code: 'binding_invalid', message: 'x', request_id: 'r', retryable: false });
      world.state = 'bound';
      return fulfil(route, 200, { ...bound, enrolee_id: 'u-user-4', job: job() });
    }
    if (path === '/enrolments/enr-1/confirm' && req.method() === 'POST') {
      world.confirms.push(req.postData() ?? '');
      world.state = 'completed';
      return fulfil(route, 200, { ...dmFixture('enrolment-completed'), enrolee_id: 'u-user-4' });
    }
    return notFound(route);
  });
  await user.goto('/settings/devices');
  await expect(user.getByText('An enrolment is waiting for you.')).toBeVisible();
  // Nothing secret is read before the person connects.
  expect(world.reads).toEqual([]);
  await user.getByRole('button', { name: 'Enrol a device for enr-1' }).click();
  const own = user.getByRole('region', { name: 'Enrol your device (enr-1)' });
  await expect(own.getByRole('button', { name: /Cancel/ })).toHaveCount(0);
  await own.getByRole('button', { name: 'Connect over USB cable' }).click();
  await expect(own.getByText(/^Added: the Backend confirmed/)).toBeVisible({ timeout: 20000 });

  expect(world.creates).toEqual([{ role: 'companion', assign_to: 'u-user-4' }]);
  expect(world.reads).toEqual([{ by: 'user', nonce: NONCE }]);
  expect(world.binds).toHaveLength(1);
  expect(signedForNonce(world.binds[0]!.body.device as never, NONCE)).toBe(true);
  expect(signedForNonce(world.binds[0]!.body.device as never, 'f'.repeat(32))).toBe(false);
  expect(world.binds[0]).toMatchObject({ by: 'user', body: { fleet_id: 'fl-a', binding_nonce: NONCE, connection: { transport: 'usb' }, device: { node_key: NODE_KEY, deployment_state: 'none' } } });
  expect(world.confirms.map((c) => JSON.parse(c).outcome)).toEqual(['provisioned']);
  expect(world.state).toBe('completed');
  // The nonce is never on either page.
  await expect(user.getByText(NONCE)).toHaveCount(0);
  expect(await user.content()).not.toContain(NONCE);
  expect(await owner.content()).not.toContain(NONCE);
  await ownerCtx.close();
  await userCtx.close();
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

overviewTest('fleet actions: a Health Ping over two devices, one refused, shows each device its own result', async ({ page, openOverview }) => {
  await fleetOwner(page);
  // Registered after the owner's routes, so it wins: the second device's read is refused.
  await page.route('**/api/device-management/v1/devices/dev-2/reads', (route) =>
    route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ code: 'forbidden', message: 'not your device', request_id: 'req-e2e', retryable: false }) }),
  );
  const starts: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().endsWith('/reads')) starts.push(r.url().split('/').slice(-2)[0]!);
  });
  await page.goto('/fleet');
  await openOverview();
  const actions = page.locator('section.fleet-actions');
  await actions.getByRole('button', { name: 'Check what the devices offer (2)' }).click();
  await actions.getByRole('button', { name: 'Ping health (2)' }).click();
  await expect(actions.getByRole('group', { name: 'Confirm Health Ping' })).toContainText('one per device');
  expect(starts).toEqual([]);
  await actions.getByRole('button', { name: 'Confirm Health Ping (2)' }).click();
  const results = actions.getByRole('region', { name: 'Health Ping results' });
  await expect(results.getByRole('row', { name: /dev-2/ })).toContainText('Refused');
  await expect(results.getByRole('row', { name: /dev-2/ })).toContainText('req-e2e');
  await expect(results.getByRole('row', { name: /Synthetic node one|dev-1/ })).toContainText(/Accepted|Succeeded/, { timeout: 10_000 });
  expect([...starts].sort()).toEqual(['dev-1', 'dev-2']);
});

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

const ADMIN_FIX = resolve(process.cwd(), '../contracts/admin-api/v1/fixtures');
const adminFixture = (name: string) => JSON.parse(readFileSync(resolve(ADMIN_FIX, `${name}.json`), 'utf8'));

/** An Instance Admin on a Backend that serves the Admin API (mocked), who owns no fleet. */
async function instanceAdmin(page: Page, roles: { fleet: string; admin: string } = { fleet: 'unavailable', admin: 'available' }) {
  const state = await mockBackend(page);
  state.signedIn = true;
  const session = fixture('session-device-user');
  session.capabilities = { ...session.capabilities, ...roles };
  await page.route('**/api/reader/v1/session', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(session) }));
  await page.route('**/api/device-management/v1/**', (route) =>
    route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not Found' }),
  );
  const nodes = adminFixture('nodes');
  await page.route('**/api/admin/v1/**', (route) => {
    const path = new URL(route.request().url()).pathname.replace('/api/admin/v1', '');
    const j = (body: unknown) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (path === '/nodes') return j(nodes);
    const n = /^\/nodes\/(node-[0-9])$/.exec(path);
    if (n) return j(nodes.nodes.find((x: { id: string }) => x.id === n[1]));
    if (path === '/status/federation') return j(adminFixture('status-federation'));
    if (path === '/status/brokers') return j({ brokers: [] });
    if (path === '/status/proxy') return j({ proxies: [] });
    if (path === '/capabilities') return j(adminFixture('capabilities'));
    return route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not Found' });
  });
}

test('infrastructure: an Instance Admin reads the nodes and a node page, read-only, and a Fleet Owner is refused a direct link', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await instanceAdmin(page);
  await page.goto('/fleet');
  const group = page.getByRole('navigation', { name: 'Infrastructure' });
  await expect(group.getByRole('list', { name: 'Nodes' }).getByRole('link')).toHaveCount(7);
  await group.getByRole('link', { name: /Broker secondary/ }).click();
  await expect(page.getByRole('heading', { level: 2, name: 'Broker secondary' })).toBeVisible();
  await expect(page.getByRole('list', { name: 'Node', exact: true })).toContainText('Down');
  // Its actions are controls of this node alone, and no device bulk action is on the page.
  await expect(page.getByRole('list', { name: 'Node actions' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Upgrade All|Health Ping/ })).toHaveCount(0);
  await page.getByRole('link', { name: 'Back to fleet' }).click();
  await expect(group).toBeVisible();

  const owner = await page.context().newPage();
  await instanceAdmin(owner, { fleet: 'available', admin: 'unavailable' });
  await owner.goto('/fleet/infra');
  await expect(owner.getByText('Infrastructure is not available to your account')).toBeVisible();
  await expect(owner.getByRole('navigation', { name: 'Infrastructure' })).toHaveCount(0);
});

test('infrastructure: a destructive node action goes through preview, confirmation and one apply', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await instanceAdmin(page);
  const sent: string[] = [];
  const preview = {
    preview_id: 'prv-1',
    action: 'node.restart',
    target_id: 'node-3',
    admin_rev: 0,
    expires_at: 4102444800,
    confirm_token: `ct_${'c'.repeat(32)}`,
    effects: { interrupts: true },
  };
  await page.route('**/api/admin/v1/actions/**', (route) => {
    const path = new URL(route.request().url()).pathname.replace('/api/admin/v1', '');
    sent.push(`${route.request().method()} ${path} ${route.request().headers()['idempotency-key'] ?? '-'}`);
    const body = path === '/actions/previews' ? preview : { action: 'node.restart', target_id: 'node-3', result: 'applied', audit_id: 'aud-1', admin_rev: 1 };
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.goto('/fleet/infra/node-3');
  await page.getByRole('button', { name: /^Preview Restart Broker primary/ }).click();
  await expect(page.getByText('It interrupts the node: what it serves is interrupted.')).toBeVisible();
  // The preview wrote nothing and applied nothing.
  expect(sent).toEqual(['POST /actions/previews -']);
  await page.getByRole('button', { name: 'Confirm restart of Broker primary' }).click();
  await expect(page.getByText(/Applied: the Backend answered that node\.restart was applied to node-3/)).toBeVisible();
  expect(sent).toHaveLength(2);
  expect(sent[1]).toMatch(/^POST \/actions\/previews\/prv-1\/apply adm-/);
});
