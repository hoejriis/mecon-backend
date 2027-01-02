import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { mockMessagingBackend } from './messagingBackend';

const VIEWPORTS = [
  { name: 'phone', width: 390, height: 844 },
  { name: 'desktop', width: 1440, height: 900 },
];

async function openDm(page: Page) {
  await page.goto('/chats');
  await page.getByRole('link', { name: /^Demo Peer/ }).click();
  await expect(page.getByText('Hello from the peer')).toBeVisible();
}
async function send(page: Page, text: string) {
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill(text);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
}

for (const vp of VIEWPORTS) {
  test.describe(`messaging at ${vp.name}`, () => {
    test.beforeEach(async ({ page }) => {
      await page.setViewportSize({ width: vp.width, height: vp.height });
    });

    test('browse, open a channel, send a DM and follow transmitted -> acked from events', async ({ page }) => {
      const violations: string[] = [];
      page.on('console', (m) => {
        if (m.text().includes('Content Security Policy')) violations.push(m.text());
      });
      const be = await mockMessagingBackend(page);
      await page.goto('/chats');
      await expect(page.getByRole('link', { name: /^Demo Peer/ })).toBeVisible();
      // Filters work on the real list.
      await page.getByRole('button', { name: 'Channels' }).click();
      await expect(page.getByRole('link', { name: /Demo Peer/ })).toHaveCount(0);
      await page.getByRole('link', { name: /Demo Channel/ }).click();
      const channelMsg = page.getByText('Synthetic channel message').locator('xpath=ancestor::li[1]');
      await expect(channelMsg).toContainText('Demo Sender');
      await page.goto('/chats');
      await page.getByRole('link', { name: /^Demo Peer/ }).click();
      await expect(page.getByText('Hello from the peer')).toBeVisible();

      await send(page, 'hello over the backend');
      await expect(page.getByText('Queued')).toBeVisible();
      expect(be.posts).toHaveLength(1);
      expect(be.posts[0]!.key).toBe(be.posts[0]!.body.client_attempt_id);
      expect(be.posts[0]!.csrf).toBe('csrf_synthetic_0123456789abcdef');

      be.setAttemptStatus('att_srv_1', 'transmitted');
      await expect(page.getByText('Transmitted', { exact: true })).toBeVisible({ timeout: 10_000 });
      // The stream resumes from the last event it has seen. Wait for that before the next event: the page can show
      // "Transmitted" from its own GET, and a slow stream would then deliver both events at once and resume from the second.
      await expect.poll(() => be.eventRequests.some((r) => r.lastEventId === 'evt_1')).toBe(true);
      be.setAttemptStatus('att_srv_1', 'acked');
      const acked = page.getByText('Delivered to device (acknowledged)');
      await expect(acked).toBeVisible({ timeout: 10_000 });
      await expect(acked).not.toContainText(/read/i);
      expect(be.posts).toHaveLength(1);
      expect(violations).toEqual([]);
    });

    test('a deep link outside the loaded list is fetched by id; an unknown id says not found', async ({ page }) => {
      const be = await mockMessagingBackend(page);
      await page.goto('/chats/c/conv_demo_0009');
      await expect(page.getByRole('heading', { name: 'Deep Link Peer' })).toBeVisible();
      await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toBeVisible();
      await expect(page.getByText('Cannot reply here')).toHaveCount(0);
      await page.goto('/chats/c/conv_nobody');
      await expect(page.getByText('Conversation not found')).toBeVisible();
      await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toHaveCount(0);
      expect(be.conversationGets).toEqual(['conv_demo_0009', 'conv_nobody']);
    });

    test('opening an unread conversation marks it read once with CSRF; a read one sends nothing', async ({ page }) => {
      const be = await mockMessagingBackend(page);
      await openDm(page);
      await expect.poll(() => be.reads.length).toBe(1);
      expect(be.reads[0]).toEqual({
        conversationId: 'conv_demo_0001',
        csrf: 'csrf_synthetic_0123456789abcdef',
        body: { up_to: 'msg_dm_0001' },
      });
      await page.waitForTimeout(1500);
      expect(be.reads).toHaveLength(1);
      await page.goto('/chats');
      await page.getByRole('link', { name: /Demo Channel/ }).click();
      await expect(page.getByText('Synthetic channel message')).toBeVisible();
      await page.waitForTimeout(500);
      expect(be.reads).toHaveLength(1);
    });

    test('an ambiguous POST failure shows unknown and posts exactly one attempt id until the user sends again', async ({ page }) => {
      const be = await mockMessagingBackend(page);
      be.postMode = 'abort';
      await openDm(page);
      await send(page, 'maybe sent');
      await expect(page.getByText('Outcome unknown — not resent')).toBeVisible();
      await expect(page.getByText('Failed', { exact: true })).toHaveCount(0);
      // Let the bounded same-attempt re-POSTs run, then wait longer: nothing new.
      await page.waitForTimeout(7000);
      expect(be.posts.length).toBeGreaterThanOrEqual(1);
      expect(new Set(be.posts.map((p) => p.key)).size).toBe(1);
      expect(new Set(be.posts.map((p) => p.body.client_attempt_id)).size).toBe(1);
      const before = be.posts.length;
      await page.waitForTimeout(3000);
      expect(be.posts.length).toBe(before);

      // The user sends again: confirmation, then a NEW attempt id for the same draft.
      be.postMode = 'ok';
      await page.getByRole('button', { name: 'Send again' }).click();
      await expect(page.getByText(/may already have been transmitted/)).toBeVisible();
      expect(be.posts.length).toBe(before);
      await page.getByRole('button', { name: 'Send as a new attempt' }).click();
      await expect(page.getByText('Queued')).toBeVisible();
      const ids = new Set(be.posts.map((p) => p.body.client_attempt_id));
      expect(ids.size).toBe(2);
      expect(new Set(be.posts.map((p) => p.body.client_draft_id)).size).toBe(1);
    });

    test('the list and the open conversation scroll on their own; the composer stays in view and the list keeps its place', async ({ page }) => {
      await mockMessagingBackend(page, { moreConversations: 40, olderDmMessages: 60 });
      await page.goto('/chats');
      const list = page.getByTestId('chats-list-pane');
      await expect(page.getByRole('link', { name: /Synthetic Peer 40/ })).toBeAttached();
      const peer20 = page.getByRole('link', { name: /Synthetic Peer 20(?!\d)/ });
      await peer20.scrollIntoViewIfNeeded();
      const top = await list.evaluate((el) => el.scrollTop);
      expect(top).toBeGreaterThan(0); // the list scrolls in its own pane
      const pageScroll = () => page.evaluate(() => [document.scrollingElement!.scrollTop, document.querySelector('.content')!.scrollTop]);
      expect(await pageScroll()).toEqual([0, 0]);

      await peer20.click();
      await expect(page.getByRole('heading', { name: 'Synthetic Peer 20' })).toBeVisible();
      if (vp.name === 'desktop') {
        expect(await list.evaluate((el) => el.scrollTop)).toBe(top); // open beside it, the list did not move
      } else {
        await page.getByRole('link', { name: 'Back to conversations' }).click();
        await expect(list).toBeVisible();
        await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBe(top); // back where it was
      }

      await page.goto('/chats/c/conv_demo_0001');
      await expect(page.getByText('Older synthetic message 60')).toBeAttached();
      const thread = page.locator('.chats .thread');
      const { scrollable, moved } = await thread.evaluate((el) => {
        el.scrollTop = 0;
        return { scrollable: el.scrollHeight > el.clientHeight, moved: el.scrollTop === 0 };
      });
      expect(scrollable && moved).toBe(true); // the history scrolls in its own region
      expect(await pageScroll()).toEqual([0, 0]); // and the page itself does not
      await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toBeInViewport();
      await expect(page.getByRole('heading', { name: /Demo Peer/ })).toBeInViewport();
    });

    test('a conversation opens at its newest message, follows only from the bottom, and offers a jump otherwise', async ({ page }) => {
      const be = await mockMessagingBackend(page, { olderDmMessages: 60 });
      await page.goto('/chats/c/conv_demo_0001');
      const thread = page.locator('.chats .thread');
      const gap = () => thread.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
      const jump = page.getByRole('button', { name: 'New messages below: jump to latest' });
      await expect(page.getByText('Hello from the peer')).toBeInViewport();
      expect(await gap()).toBeLessThanOrEqual(1);

      be.receiveDm('Incoming while at the bottom');
      await expect(page.getByText('Incoming while at the bottom')).toBeInViewport();
      await expect.poll(gap).toBeLessThanOrEqual(1);
      await expect(jump).toHaveCount(0);

      await thread.evaluate((el) => el.scrollTo(0, 0));
      be.receiveDm('Incoming while reading older');
      await expect(page.getByText('Incoming while reading older')).toBeAttached();
      await expect(jump).toBeVisible();
      expect(await thread.evaluate((el) => el.scrollTop)).toBe(0); // not pulled away from what was being read
      await jump.click();
      await expect(page.getByText('Incoming while reading older')).toBeInViewport();
      await expect(jump).toHaveCount(0);

      await thread.evaluate((el) => el.scrollTo(0, 0));
      await send(page, 'my own note');
      await expect(page.getByText('my own note')).toBeInViewport(); // an own send is always shown
      await expect(jump).toHaveCount(0);
    });

    test("someone else's message is followed or announced while an own send stays pending", async ({ page }) => {
      // An attempt whose outcome is unknown never merges into history (nor does any Bluetooth or USB
      // send): it stays pending below the thread, and must not hide what others send.
      const be = await mockMessagingBackend(page, { olderDmMessages: 60 });
      be.postMode = 'abort';
      await page.goto('/chats/c/conv_demo_0001');
      await expect(page.getByText('Hello from the peer')).toBeInViewport();
      await send(page, 'my unknown send');
      await expect(page.getByText('Outcome unknown — not resent')).toBeVisible();
      const thread = page.locator('.chats .thread');
      const jump = page.getByRole('button', { name: 'New messages below: jump to latest' });

      be.receiveDm('Followed past a pending send');
      await expect(page.getByText('Followed past a pending send')).toBeAttached();
      await expect.poll(() => thread.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThanOrEqual(1);
      await expect(jump).toHaveCount(0);

      await thread.evaluate((el) => el.scrollTo(0, 0));
      be.receiveDm('Announced past a pending send');
      await expect(page.getByText('Announced past a pending send')).toBeAttached();
      await expect(jump).toBeVisible();
      await expect(page.getByRole('status').filter({ hasText: 'New messages below.' })).toBeAttached();
    });

    test('loading older messages keeps the reader in place', async ({ page }) => {
      await mockMessagingBackend(page, { olderDmMessages: 60, dmPageSize: 20 });
      await page.goto('/chats/c/conv_demo_0001');
      const thread = page.locator('.chats .thread');
      await expect(page.getByText('Hello from the peer')).toBeInViewport();
      await thread.evaluate((el) => el.scrollTo(0, 0));
      const oldest = page.getByText('Older synthetic message 19', { exact: true });
      const offset = () => oldest.evaluate((el) => el.getBoundingClientRect().top - el.closest('.thread')!.getBoundingClientRect().top);
      const before = await offset();
      await page.getByRole('button', { name: 'Load older messages' }).click();
      await expect(page.getByText('Older synthetic message 39', { exact: true })).toBeAttached();
      expect(Math.abs((await offset()) - before)).toBeLessThanOrEqual(1);
      expect(await thread.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    });

    test('the on-screen keyboard: the composer and the header stay in view above it, and the newest message stays at the bottom', async ({ page }) => {
      test.skip(vp.name !== 'phone', 'phone only');
      // SIMULATED keyboard: with `interactive-widget=resizes-content` the browser shrinks the layout viewport
      // while the keyboard is open, which is what resizing the viewport here does. Hardware check still to run.
      await mockMessagingBackend(page, { olderDmMessages: 60 });
      await page.goto('/chats/c/conv_demo_0001');
      // The page asks the browser to resize the layout for the keyboard; without it the keyboard covers the page instead.
      expect(await page.locator('meta[name="viewport"]').getAttribute('content')).toContain('interactive-widget=resizes-content');
      const thread = page.locator('.chats .thread');
      const gap = () => thread.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
      const box = page.getByRole('textbox', { name: 'Message', exact: true });
      await expect(page.getByText('Hello from the peer')).toBeInViewport();
      await box.focus();
      await page.setViewportSize({ width: vp.width, height: 480 }); // the keyboard opens
      await expect(box).toBeInViewport();
      await expect(box).toBeFocused();
      await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeInViewport();
      await expect(page.getByRole('heading', { name: /Demo Peer/ })).toBeInViewport();
      await expect.poll(gap).toBeLessThanOrEqual(2); // still at the newest message
      await expect(page.getByText('Hello from the peer')).toBeInViewport();
      expect(await page.evaluate(() => [document.scrollingElement!.scrollTop, document.querySelector('.content')!.scrollTop])).toEqual([0, 0]);
      await send(page, 'typed with the keyboard open');
      await expect(page.getByText('typed with the keyboard open')).toBeAttached();
      await expect.poll(gap).toBeLessThanOrEqual(2); // the send is shown at the bottom (it can be taller than the thread here)
      await expect(box).toBeInViewport();
      await page.setViewportSize({ width: vp.width, height: vp.height }); // the keyboard closes
      await expect.poll(gap).toBeLessThanOrEqual(2);
    });

    test('the message box is one line that grows with the text up to a limit, and the composer stays in view', async ({ page }) => {
      await mockMessagingBackend(page, { olderDmMessages: 60 });
      await page.goto('/chats/c/conv_demo_0001');
      const box = page.getByRole('textbox', { name: 'Message', exact: true });
      const send = page.getByRole('button', { name: 'Send', exact: true });
      await expect(box).toBeVisible();
      const one = (await box.boundingBox())!.height;
      const sendBox = (await send.boundingBox())!;
      expect(Math.abs(sendBox.y + sendBox.height - ((await box.boundingBox())!.y + one))).toBeLessThanOrEqual(2); // side by side
      await box.fill('line 1\nline 2\nline 3');
      await expect.poll(async () => (await box.boundingBox())!.height).toBeGreaterThan(one);
      await box.fill(Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n'));
      const capped = (await box.boundingBox())!.height;
      expect(capped).toBeLessThan(one * 8); // capped; the box scrolls instead
      expect(await box.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
      await expect(send).toBeInViewport();
      await expect(page.getByText('Budget unknown: this Backend does not state one.')).toBeInViewport();
    });

    for (const scheme of ['light', 'dark'] as const) {
      test(`axe on the conversation view (${scheme}): 0 serious or critical`, async ({ page }) => {
        await page.emulateMedia({ colorScheme: scheme });
        const be = await mockMessagingBackend(page);
        be.postMode = 'abort';
        await openDm(page);
        await send(page, 'status for axe');
        await expect(page.getByText('Outcome unknown — not resent')).toBeVisible();
        await expect(page.getByRole('button', { name: 'Send again' })).toBeVisible();
        await page.getByRole('button', { name: 'Send again' }).click(); // shows the confirmation too
        await expect(page.getByText(/may already have been transmitted/)).toBeVisible();
        const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
        const bad = results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
        expect(bad.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
        await page.screenshot({ path: `e2e-artifacts/messaging-${scheme}-${vp.name}.png` });
      });
    }
  });
}
