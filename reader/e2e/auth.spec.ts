import { expect, test } from '@playwright/test';
import { fixture, LOGIN_CODE, mockBackend } from './backend';

test('login -> signed in -> sign out at phone viewport', async ({ page }) => {
  const violations: string[] = [];
  page.on('console', (m) => {
    if (m.text().includes('Content Security Policy')) violations.push(m.text());
  });
  await page.setViewportSize({ width: 390, height: 844 });
  const state = await mockBackend(page);

  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await expect(page.getByText('If this address has an account, a sign-in link is on its way.')).toBeVisible();
  await page.screenshot({ path: 'e2e-artifacts/phone-login.png' });

  await page.getByLabel('Email address').fill('alice@example.invalid');
  await page.getByRole('button', { name: 'Email me a sign-in link' }).click();
  await expect(page.getByText('Check your email')).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('mecon.reader.pending-login'))).toContain(
    fixture('login-started').request_id,
  );

  // Approval asks for the code the link's page shows; it signs nothing in by itself.
  const code = page.getByLabel('Confirmation code');
  await expect(code).toBeVisible({ timeout: 15_000 });
  await expect(code).toHaveAttribute('autocomplete', 'one-time-code');
  await expect(code).toBeFocused();
  expect(state.signedIn).toBe(false);
  await page.screenshot({ path: 'e2e-artifacts/phone-login-code.png' });

  // A wrong code shows the attempts left and keeps the step.
  await code.fill('wxyz-2345');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('alert')).toHaveText('That code is not right. 4 attempts left.');

  // Lower case with a hyphen and a space is the same code.
  await code.fill(`${LOGIN_CODE.slice(0, 4).toLowerCase()}-${LOGIN_CODE.slice(4, 6)} ${LOGIN_CODE.slice(6)}`);
  await page.getByRole('button', { name: 'Sign in' }).click();
  const nav = page.getByRole('navigation', { name: 'Main' });
  await expect(nav).toBeVisible();
  expect(state.confirms).toEqual([{ code: 'WXYZ2345' }, { code: LOGIN_CODE }]);
  expect(await page.evaluate(() => localStorage.getItem('mecon.reader.pending-login'))).toBeNull();

  await nav.getByRole('link', { name: 'Settings' }).click();
  await page.getByRole('navigation', { name: 'Settings' }).getByRole('link', { name: 'Device Settings' }).click();
  await expect(page.getByText('Synthetic Companion')).toBeVisible();
  await page.screenshot({ path: 'e2e-artifacts/phone-settings.png' });

  await page.getByRole('link', { name: 'Back to settings' }).click();
  await page.getByRole('navigation', { name: 'Settings' }).getByRole('link', { name: 'User Settings' }).click();
  await expect(page.getByText('Alice (synthetic)')).toBeVisible();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  expect(state.logoutCsrf).toEqual([fixture('session-device-user').csrf_token]);
  expect(violations).toEqual([]);
});

test('five wrong codes end the request; "Start again" returns to the email form', async ({ page }) => {
  const violations: string[] = [];
  page.on('console', (m) => {
    if (m.text().includes('Content Security Policy')) violations.push(m.text());
  });
  const state = await mockBackend(page, { approveAfterPolls: 1 });
  await page.goto('/');
  await page.getByLabel('Email address').fill('alice@example.org');
  await page.getByRole('button', { name: 'Email me a sign-in link' }).click();
  const code = page.getByLabel('Confirmation code');
  await expect(code).toBeVisible({ timeout: 15_000 });

  for (const left of [4, 3, 2, 1]) {
    await code.fill('WXYZ2345');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByRole('alert')).toHaveText(
      `That code is not right. ${left} ${left === 1 ? 'attempt' : 'attempts'} left.`,
    );
  }
  await code.fill('WXYZ2345');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('alert')).toContainText('this sign-in request has ended');
  await expect(code).toBeHidden();
  expect(state.confirms).toHaveLength(5);
  expect(state.signedIn).toBe(false);
  expect(await page.evaluate(() => localStorage.getItem('mecon.reader.pending-login'))).toBeNull();
  await page.screenshot({ path: 'e2e-artifacts/phone-login-ended.png' });

  await page.getByRole('button', { name: 'Start again' }).click();
  await expect(page.getByLabel('Email address')).toBeVisible();
  expect(violations).toEqual([]);
});

test('publishes /version.json next to the bundle', async ({ request }) => {
  const res = await request.get('/version.json');
  expect(res.ok()).toBe(true);
  const body = await res.json();
  expect(body).toHaveProperty('commit');
});
