import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { installSim } from './bleSim';
import { mockLeaseBackend } from './leaseBackend';
import { mockMessagingBackend } from './messagingBackend';

// SIMULATED: the Backend is route mocks, the Companion is a fake navigator.bluetooth (no hardware, no RF).
// The browser, the production build and its CSP, IndexedDB, WebCrypto, the service worker, the offline
// switch and the virtual passkey are real Chromium.
const SIMULATED = 'SIMULATED — not hardware verified';
const ORIGIN = 'http://localhost:4173'; // WebAuthn needs a domain as relying party id, not 127.0.0.1
const OWN_KEY_PREFIX = '111111'; // the synthetic Companion's own public key starts 11 11 11
const SIM = { mecon: true };

async function addAuthenticator(page: Page, context: BrowserContext) {
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true, hasPrf: true } as never,
  });
}

async function connectBluetooth(page: Page) {
  await page.getByRole('button', { name: 'Connect Bluetooth device' }).click();
  await expect(page.getByTestId('device-ble')).toContainText('Bluetooth device connected', { timeout: 15_000 });
}

/** Nothing to choose: Alice is found on the device by her key prefix, and the Reader says so. */
async function chooseAlice(page: Page) {
  await expect(page.getByTestId('device-destination')).toHaveText("Device contact: Alice Synthetic (a1a1a1), found by the contact's key prefix.");
  await expect(page.getByLabel('Device contact')).toHaveCount(0);
}

async function signedInAndCached(page: Page, context: BrowserContext, lease: Parameters<typeof mockLeaseBackend>[1] = {}) {
  await addAuthenticator(page, context);
  const msg = await mockMessagingBackend(page, { identityPrefix: OWN_KEY_PREFIX });
  const be = Object.assign(await mockLeaseBackend(page, lease), { msg });
  await page.goto(`${ORIGIN}/settings/app`);
  await page.getByRole('button', { name: 'Set up with a passkey' }).click();
  await expect(page.getByText('Unlocked with a passkey')).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => be.leaseRequests).toBeGreaterThan(0);
  await page.getByRole('link', { name: 'Chats' }).click();
  await page.getByRole('link', { name: /Demo Peer \(merged pair\)/ }).click();
  await expect(page.getByText('Hello from the peer')).toBeVisible();
  await page.waitForTimeout(1500); // the cache write (conversations, identities) is debounced
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  return be;
}

async function goOffline(page: Page, context: BrowserContext, be: { down: boolean }) {
  be.down = true;
  await context.setOffline(true);
  await page.reload();
}

test.describe(`${SIMULATED}: Backend sending off (connect a device with no composer path)`, () => {
  test('a device API and no device: the composer shows the connect buttons, Send is disabled; connecting offers the local path, and a send goes only to the device', async ({ page }) => {
    const sim = await installSim(page, { sim: SIM });
    const msg = await mockMessagingBackend(page, { identityPrefix: OWN_KEY_PREFIX, send: 'unavailable' });
    await page.goto('/chats');
    await page.getByRole('link', { name: /Demo Peer \(merged pair\)/ }).click();
    await expect(page.getByText('Hello from the peer')).toBeVisible();
    await expect(page.getByText('Sending is not available')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Connect Bluetooth device' })).toBeVisible();
    await expect(page.getByRole('radio')).toHaveCount(0);
    await expect(page.getByText(/Sent through the Backend/)).toHaveCount(0);
    await page.getByRole('textbox', { name: 'Message', exact: true }).fill('hello with the Backend off');
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();

    await connectBluetooth(page);
    await expect(page.getByText(/Sent through the Bluetooth\./)).toBeVisible();
    await chooseAlice(page);
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page.getByText('You · not yet in history · via Bluetooth')).toBeVisible();
    expect(await sim.sendWrites()).toBe(1);
    expect(msg.posts).toHaveLength(0);
  });

  test('no Bluetooth or USB API and no device: the honest unavailable state, no composer', async ({ page }) => {
    await page.addInitScript(() => {
      // `'bluetooth' in navigator` must be false, not just undefined.
      for (const k of ['bluetooth', 'serial']) delete (Navigator.prototype as unknown as Record<string, unknown>)[k];
    });
    await mockMessagingBackend(page, { identityPrefix: OWN_KEY_PREFIX, send: 'unavailable' });
    await page.goto('/chats');
    await page.getByRole('link', { name: /Demo Peer \(merged pair\)/ }).click();
    await expect(page.getByText('Hello from the peer')).toBeVisible();
    await expect(page.getByText('Sending is not available')).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Connect/ })).toHaveCount(0);
  });
});

test.describe(`${SIMULATED}: local sends from the Chats composer`, () => {
  test('online with a device: Bluetooth is the default, send, accepted and the recipient ACK are shown; nothing goes to the Backend', async ({ page }) => {
    const violations: string[] = [];
    page.on('console', (m) => {
      if (m.text().includes('Content Security Policy')) violations.push(m.text());
    });
    const sim = await installSim(page, { sim: SIM });
    const msg = await mockMessagingBackend(page, { identityPrefix: OWN_KEY_PREFIX });
    await page.goto('/chats');
    await page.getByRole('link', { name: /Demo Peer \(merged pair\)/ }).click();
    await expect(page.getByText('Hello from the peer')).toBeVisible();
    // Before a device is connected: Backend only, and the Reader says where it goes.
    await expect(page.getByText(/Sent through the Backend\./)).toBeVisible();
    await expect(page.getByRole('radio', { name: 'Bluetooth' })).toHaveCount(0);

    await connectBluetooth(page);
    // The connected device is the sender's own and found the contact: it is the default, before the Backend.
    await expect(page.getByRole('radio', { name: 'Bluetooth' })).toBeChecked();
    await expect(page.getByRole('radio', { name: 'Backend' })).not.toBeChecked();
    // The device path counts against the firmware's own limit, not the Backend's.
    await expect(page.getByText(/^\d+ of 160 bytes left$/)).toBeVisible();
    await chooseAlice(page);
    await page.getByRole('textbox', { name: 'Message', exact: true }).fill('hello over bluetooth');
    await page.getByRole('button', { name: 'Send', exact: true }).click();

    await expect(page.getByText('Acknowledged by the recipient device')).toBeVisible();
    await expect(page.getByTestId('attempt-facts')).toHaveText('Device accepted: yes · Radio transmitted: not observed · Recipient ACK: yes');
    await expect(page.getByText('You · not yet in history · via Bluetooth')).toBeVisible();
    expect(await sim.sendWrites()).toBe(1);
    expect(msg.posts).toHaveLength(0);
    await page.screenshot({ path: 'e2e-artifacts/local-send-online-bluetooth-acked.png' });
    expect(violations).toEqual([]);
  });

  test('online, a lost notification: outcome unknown, exactly one device write, zero Backend POSTs, and no automatic resend or reroute', async ({ page }) => {
    const sim = await installSim(page, { sim: SIM });
    const msg = await mockMessagingBackend(page, { identityPrefix: OWN_KEY_PREFIX });
    await page.goto('/chats');
    await page.getByRole('link', { name: /Demo Peer \(merged pair\)/ }).click();
    await expect(page.getByText('Hello from the peer')).toBeVisible();
    await connectBluetooth(page);
    await page.getByRole('radio', { name: 'Bluetooth' }).check();
    await chooseAlice(page);
    await page.evaluate(() => {
      (window as unknown as { __ble: { mock: { faults: { dropNextSendReply: boolean } } } }).__ble.mock.faults.dropNextSendReply = true;
    });
    await page.getByRole('textbox', { name: 'Message', exact: true }).fill('lost reply');
    await page.getByRole('button', { name: 'Send', exact: true }).click();

    await expect(page.getByText('Outcome unknown — not resent')).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(7000); // longer than any Reader timer: still nothing more
    expect(await sim.sendWrites()).toBe(1);
    expect(await sim.rfCount()).toBe(1); // the device did transmit; the Reader never learned it, and says unknown
    expect(msg.posts).toHaveLength(0);
    await expect(page.getByRole('button', { name: 'Send again' })).toBeVisible();
    await page.screenshot({ path: 'e2e-artifacts/local-send-unknown.png' });
  });

  test('the device goes away before Send: nothing is sent, the draft is kept, the Backend is not chosen for the user, and the device path comes back when it reconnects', async ({ page }) => {
    const sim = await installSim(page, { sim: SIM });
    const msg = await mockMessagingBackend(page, { identityPrefix: OWN_KEY_PREFIX });
    await page.goto('/chats');
    await page.getByRole('link', { name: /Demo Peer \(merged pair\)/ }).click();
    await expect(page.getByText('Hello from the peer')).toBeVisible();
    await connectBluetooth(page);
    await expect(page.getByRole('radio', { name: 'Bluetooth' })).toBeChecked();
    await chooseAlice(page);
    const box = page.getByRole('textbox', { name: 'Message', exact: true });
    await box.fill('written before the device went away');

    await sim.dropLink();
    await expect(page.getByTestId('path-gone')).toHaveText('Bluetooth is no longer available. Choose a path to send; nothing is sent another way for you.');
    await expect(page.getByRole('radio', { name: 'Backend' })).not.toBeChecked();
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
    await expect(box).toHaveValue('written before the device went away');
    await page.waitForTimeout(1500);
    expect(await sim.sendWrites()).toBe(0);
    expect(msg.posts).toHaveLength(0);

    // Reconnected: the device path is shown again and still the choice; the send goes once, to the device.
    await connectBluetooth(page);
    await expect(page.getByRole('radio', { name: 'Bluetooth' })).toBeChecked();
    await expect(page.getByTestId('path-gone')).toHaveCount(0);
    await chooseAlice(page);
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page.getByText('You · not yet in history · via Bluetooth')).toBeVisible();
    expect(await sim.sendWrites()).toBe(1);
    expect(msg.posts).toHaveLength(0);
  });

  test('the link drops after the device took the send: outcome unknown, one device write, no resend on reconnect, and nothing moves to the Backend', async ({ page }) => {
    const sim = await installSim(page, { sim: SIM });
    const msg = await mockMessagingBackend(page, { identityPrefix: OWN_KEY_PREFIX });
    await page.goto('/chats');
    await page.getByRole('link', { name: /Demo Peer \(merged pair\)/ }).click();
    await expect(page.getByText('Hello from the peer')).toBeVisible();
    await connectBluetooth(page);
    await expect(page.getByRole('radio', { name: 'Bluetooth' })).toBeChecked();
    await chooseAlice(page);
    await sim.disconnectOnSend('after_device'); // the device processes it (and transmits), then the link drops before any reply
    await page.getByRole('textbox', { name: 'Message', exact: true }).fill('the link dropped');
    await page.getByRole('button', { name: 'Send', exact: true }).click();

    await expect(page.getByText('Outcome unknown — not resent')).toBeVisible({ timeout: 15_000 });
    expect(await sim.sendWrites()).toBe(1);
    expect(await sim.rfCount()).toBe(1); // it did go out; the Reader cannot know that, and says unknown
    await expect(page.getByTestId('path-gone')).toBeVisible();
    await expect(page.getByRole('radio', { name: 'Backend' })).not.toBeChecked();

    // Reconnecting writes nothing by itself: a new send is a new user action.
    await sim.disconnectOnSend(null);
    await connectBluetooth(page);
    await page.waitForTimeout(3000);
    expect(await sim.sendWrites()).toBe(1);
    expect(msg.posts).toHaveLength(0);
    await expect(page.getByText('Outcome unknown — not resent')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Send again' })).toBeVisible();
  });
});

test.describe(`${SIMULATED}: offline local sends are gated by the lease`, () => {
  test('offline with a valid lease: the device send is allowed, shows its facts, and the attempt survives a reload offline', async ({ page, context }) => {
    const sim = await installSim(page, { sim: SIM });
    const be = await signedInAndCached(page, context);
    await goOffline(page, context, be);
    await page.getByRole('button', { name: 'Unlock with passkey' }).click();
    await expect(page.getByTestId('lease-line')).toContainText('Offline lease valid until');
    await page.getByRole('button', { name: /Demo Peer \(merged pair\)/ }).click();
    await expect(page.getByRole('heading', { name: 'Through a device' })).toBeVisible();
    await expect(page.getByTestId('local-send-blocked')).toHaveCount(0);
    // Offline there is no Backend path to offer.
    await connectBluetooth(page);
    await expect(page.getByRole('radio', { name: 'Backend' })).toHaveCount(0);
    await expect(page.getByText(/Sent through the Bluetooth\./)).toBeVisible();
    await chooseAlice(page);
    await page.getByRole('textbox', { name: 'Message', exact: true }).fill('offline hello');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page.getByText('Acknowledged by the recipient device')).toBeVisible();
    expect(await sim.sendWrites()).toBe(1);
    expect(be.msg.posts).toHaveLength(0);
    await page.screenshot({ path: 'e2e-artifacts/local-send-offline-lease-valid.png' });

    // A channel: this simulated device has no channel list, so no local path and no slot entry, offline either.
    await page.getByRole('button', { name: /Demo Channel/ }).click();
    await expect(page.getByTestId('local-unavailable-ble')).toContainText("Sending to a channel through a device needs the device's channel list");
    await expect(page.getByRole('spinbutton')).toHaveCount(0);
    await page.getByRole('textbox', { name: 'Message', exact: true }).fill('to a channel');
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
    expect(await sim.sendWrites()).toBe(1);

    // The attempt is in the encrypted cache with its path: after a reload and an unlock it is still there, nothing is sent again.
    await page.waitForTimeout(500);
    await page.reload();
    await page.getByRole('button', { name: 'Unlock with passkey' }).click();
    await page.getByRole('button', { name: /Demo Peer \(merged pair\)/ }).click();
    await expect(page.getByText('You · via Bluetooth')).toBeVisible();
    await expect(page.getByText('Acknowledged by the recipient device')).toBeVisible();
    expect(await sim.totalWrites()).toBe(0); // the reloaded page has a fresh simulated device: nothing was written to it
  });

  test('a revoked lease: once the Reader has seen the signing key revoked, offline sending is blocked with the reason and nothing is written', async ({ page, context }) => {
    const sim = await installSim(page, { sim: SIM });
    const be = await signedInAndCached(page, context);
    // The operator revokes the key that signed the stored lease, and the Backend issues no new one.
    be.keyRevoked = true;
    be.refuseLeases = true;
    const keyReadsBefore = be.keyRequests;
    // A later visit, online: unlocked, the Reader reads the keys again, and the stored lease no longer verifies.
    await page.goto(`${ORIGIN}/settings/app`);
    await page.getByRole('button', { name: 'Unlock with passkey' }).click();
    await expect.poll(() => be.keyRequests, { timeout: 10_000 }).toBeGreaterThan(keyReadsBefore);
    await page.waitForTimeout(500); // the new key list is written to the cache
    await goOffline(page, context, be);
    await page.getByRole('button', { name: 'Unlock with passkey' }).click();
    await page.getByRole('button', { name: /Demo Peer \(merged pair\)/ }).click();
    await expect(page.getByTestId('local-send-blocked')).toContainText('signed by a key this Reader does not know');
    await expect(page.getByText('Hello from the peer')).toBeVisible(); // still readable
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toHaveCount(0);
    expect(await sim.totalWrites()).toBe(0);
    expect(be.msg.posts).toHaveLength(0);
  });

  test('offline with an expired lease: blocked and read-only, with the reason, and no way to write to a device', async ({ page, context }) => {
    const sim = await installSim(page, { sim: SIM });
    // Issued 7 days minus 6 s ago: valid when stored, expired six seconds later.
    const be = await signedInAndCached(page, context, { issuedOffsetMs: -(7 * 86_400_000 - 6000), lifeMs: 7 * 86_400_000 });
    await page.waitForTimeout(6500);
    await goOffline(page, context, be);
    await page.getByRole('button', { name: 'Unlock with passkey' }).click();
    await expect(page.getByTestId('read-only')).toContainText('Read-only');
    await page.getByRole('button', { name: /Demo Peer \(merged pair\)/ }).click();
    await expect(page.getByTestId('local-send-blocked')).toContainText('expired');
    await expect(page.getByText('Hello from the peer')).toBeVisible(); // still readable
    await expect(page.getByRole('textbox')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^Send/ })).toHaveCount(0);
    expect(await sim.totalWrites()).toBe(0);
    await page.screenshot({ path: 'e2e-artifacts/local-send-offline-lease-expired.png' });
  });
});
