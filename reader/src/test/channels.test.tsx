import { StrictMode } from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../App';
import { AuthProvider } from '../auth/AuthContext';
import type { Capabilities, Channel, ChannelWrite, DeviceWrite, Identity } from '../api/types';
import { FOLLOW_EVERY_MS, FOLLOW_FOR_MS } from '../writes/deviceWrites';
import catalogue from '../../../contracts/reader-api/v1/fixtures/channel-catalogue.json';
import invite from '../../../contracts/reader-api/v1/fixtures/channel-invite.json';
import { createBackend, fx, json, sessionWith, type Backend } from './backend';
import { identities, page } from './m2';

let b: Backend;
const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const CSRF = (fx.session as { csrf_token: string }).csrf_token;
const SECRET = '9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f';
const QUIET = 'chan_demo_0002';
const WRITE = 'GET /device-writes/dwr_demo_0003';

const pub: Channel = { id: 'chan_demo_0001', name: 'Demo Channel', visibility: 'public', hash: '11', can_share: false };
const ops: Channel = { id: 'chan_demo_0005', name: 'Ops Channel', visibility: 'private', hash: '5f', can_share: true };
const second: Identity = { id: 'ident_demo_0004', display_name: 'Second Companion', public_key_prefix: 'c4c4c4', device_id: 'dev_demo_0004', can_send: true };

function deviceWrite(over: Partial<DeviceWrite> = {}): DeviceWrite {
  return {
    id: 'dwr_demo_0003', kind: 'channel_add', identity_id: 'ident_demo_0001', target: { kind: 'channel', id: QUIET },
    status: 'queued', detail: null, slot: null, created_at: '2030-01-15T10:00:00Z', updated_at: '2030-01-15T10:00:00Z', ...over,
  };
}
const channelWrite = (over: Partial<DeviceWrite> = {}, channel: Channel | null = null): ChannelWrite => ({ channel, device_write: deviceWrite(over) });

function routes(over: { writes?: Capabilities['contact_channel_writes']; idents?: Identity[] } = {}) {
  b.on('GET /session', json(sessionWith({ messaging: 'available', send: 'available', events: 'unavailable', contact_channel_writes: over.writes ?? 'available' })));
  b.on('GET /channels', json(page([pub, ops])));
  b.on('GET /channel-catalogue', json(catalogue));
  b.on('GET /identities', json(page(over.idents ?? identities)));
}

function mount(strict = false, at = '/chats/channels') {
  const tree = (
    <MemoryRouter initialEntries={[at]}>
      <AuthProvider>
        <App />
      </AuthProvider>
    </MemoryRouter>
  );
  return render(strict ? <StrictMode>{tree}</StrictMode> : tree);
}

const writeCalls = () => b.calls.filter((c) => c.api && c.method !== 'GET');
const rowOf = async (name: string) => (await screen.findByText(name)).closest('li') as HTMLElement;
const user = () => userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
/** The key in any form the DOM could hold it: text, attributes, or a live input value. */
function keyInDom(key: string) {
  if (document.body.innerHTML.includes(key)) return true;
  return Array.from(document.querySelectorAll('input')).some((i) => i.value.includes(key));
}

const setClipboard = (value: unknown) => Object.defineProperty(navigator, 'clipboard', { value, configurable: true, writable: true });

async function joinQuiet(u: ReturnType<typeof user>) {
  await screen.findByRole('heading', { name: 'Add a channel' });
  await u.selectOptions(await screen.findByLabelText('Channel'), QUIET);
  await u.click(screen.getByRole('button', { name: 'Join channel' }));
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.clear();
  sessionStorage.clear();
  b = createBackend();
  vi.stubGlobal('fetch', b.fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Channels page without the writes', () => {
  it.each(['unavailable', 'forbidden', undefined] as const)('lists channels but offers no write control when contact_channel_writes is %s', async (state) => {
    routes({ writes: state });
    if (state === undefined) {
      const s = sessionWith({ messaging: 'available', send: 'available', events: 'unavailable' });
      delete (s.capabilities as Partial<Capabilities>).contact_channel_writes;
      b.on('GET /session', json(s));
    }
    mount();
    expect(await screen.findByText('Ops Channel')).toBeInTheDocument();
    expect(screen.getByText('Demo Channel')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Share/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Leave/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Add a channel' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Join channel' })).not.toBeInTheDocument();
    expect(writeCalls()).toEqual([]);
    expect(b.count('GET /channel-catalogue')).toBe(0);
    expect(b.calls.filter((c) => c.path.startsWith('/device-writes'))).toEqual([]);
  });

  it('says channels are not available when messaging is not', async () => {
    b.on('GET /session', json(sessionWith({ messaging: 'unavailable', contact_channel_writes: 'available' })));
    mount();
    expect(await screen.findByText('Channels are not available')).toBeInTheDocument();
    expect(b.calls.filter((c) => c.api && c.path !== '/session')).toEqual([]);
  });

  it('the Chats list links to the Channels page', async () => {
    routes();
    b.on('GET /conversations', json(page([])));
    b.on('GET /contacts?limit=200', json(page([])));
    const u = user();
    mount(false, '/chats');
    await u.click(await screen.findByRole('link', { name: 'Channels' }));
    expect(await screen.findByRole('heading', { name: 'Channels', level: 1 })).toBeInTheDocument();
  });
});

describe('join from the catalogue', () => {
  it('joins with CSRF and a fresh Idempotency-Key, shows queued, follows it, then applied with its slot', async () => {
    routes();
    const u = user();
    mount();
    b.on('POST /channels', json(channelWrite(), 201));
    b.on(WRITE, json(deviceWrite()), json(deviceWrite({ status: 'applied', slot: 3 })));
    // One writable identity: used as it is, named.
    await screen.findByRole('heading', { name: 'Add a channel' });
    expect(screen.getByText('Companion: Demo Companion')).toBeInTheDocument();
    await joinQuiet(u);
    expect(await screen.findByText('Queued')).toBeInTheDocument();
    expect(screen.getByText('Join Quiet Private Channel on Demo Companion')).toBeInTheDocument();
    const [post] = b.callsTo('POST /channels');
    expect(JSON.parse(post!.body!)).toEqual({ identity_id: 'ident_demo_0001', source: { kind: 'catalogue', channel_id: QUIET } });
    expect(post!.headers.get('X-CSRF-Token')).toBe(CSRF);
    const key1 = post!.headers.get('Idempotency-Key');
    expect(key1).toMatch(/^[0-9a-f-]{36}$/);

    const listsBefore = b.count('GET /channels');
    await tick(FOLLOW_EVERY_MS);
    expect(b.count(WRITE)).toBe(1);
    await tick(FOLLOW_EVERY_MS);
    expect(await screen.findByText('Applied on the Companion.')).toBeInTheDocument();
    expect(screen.getByText(/In slot 3\./)).toBeInTheDocument();
    // A finished write changes what the lists show, so both are read again.
    await waitFor(() => expect(b.count('GET /channels')).toBeGreaterThan(listsBefore));
    await tick(FOLLOW_EVERY_MS * 3);
    expect(b.count(WRITE)).toBe(2);

    // A second action is a second key.
    b.on('POST /channels', json(channelWrite({ id: 'dwr_demo_0004', status: 'applied', slot: 4 }), 201));
    await u.selectOptions(screen.getByLabelText('Channel'), QUIET);
    await u.click(screen.getByRole('button', { name: 'Join channel' }));
    await waitFor(() => expect(b.count('POST /channels')).toBe(2));
    expect(b.callsTo('POST /channels')[1]!.headers.get('Idempotency-Key')).not.toBe(key1);
  });

  it('a refusal (already_member) shows the contract message and is never resent', async () => {
    routes();
    const u = user();
    mount();
    b.on('POST /channels', json({ code: 'already_member', message: 'That Companion already carries the channel.', request_id: 'r', retryable: false }, 409));
    await joinQuiet(u);
    expect(await screen.findByText(/That Companion already carries the channel\./)).toBeInTheDocument();
    await tick(FOLLOW_FOR_MS);
    expect(b.count('POST /channels')).toBe(1);
    expect(screen.queryByRole('button', { name: 'Check again' })).not.toBeInTheDocument();
  });

  it('a Companion with no free slot: accepted, then failed with no_free_slot', async () => {
    routes();
    const u = user();
    mount();
    b.on('POST /channels', json(channelWrite(), 201));
    b.on(WRITE, json(deviceWrite({ status: 'failed', detail: 'no_free_slot: Quiet Private Channel' })));
    await joinQuiet(u);
    await screen.findByText('Queued');
    await tick(FOLLOW_EVERY_MS);
    expect(await screen.findByText('Failed on the Companion')).toBeInTheDocument();
    expect(screen.getByText(/no_free_slot: Quiet Private Channel/)).toBeInTheDocument();
    expect(screen.queryByText(/In slot/)).not.toBeInTheDocument();
  });

  it('with several Companions the user must pick one; nothing is chosen for them', async () => {
    routes({ idents: [...identities, second] });
    const u = user();
    mount();
    await screen.findByRole('heading', { name: 'Add a channel' });
    const picker = screen.getByLabelText('Add to the Companion of');
    expect(picker).toHaveValue('');
    expect(within(picker).getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Choose a Companion',
      'Demo Companion (a1b2c3)',
      'Second Companion (c4c4c4)',
    ]);
    await u.selectOptions(await screen.findByLabelText('Channel'), QUIET);
    expect(screen.getByRole('button', { name: 'Join channel' })).toBeDisabled();
    b.on('POST /channels', json(channelWrite({ status: 'applied', slot: 1, identity_id: second.id }), 201));
    await u.selectOptions(picker, second.id);
    await u.click(screen.getByRole('button', { name: 'Join channel' }));
    await waitFor(() => expect(b.count('POST /channels')).toBe(1));
    expect(JSON.parse(b.callsTo('POST /channels')[0]!.body!)).toMatchObject({ identity_id: second.id });
  });
});

describe('add a private channel by name and key', () => {
  it('sends the key once in the body (lower-cased), clears the input, and never shows it again', async () => {
    routes();
    const u = user();
    mount();
    await screen.findByRole('heading', { name: 'Add a channel' });
    await u.click(screen.getByRole('radio', { name: 'Private channel by name and key' }));
    await u.type(screen.getByLabelText('Name'), ' Private Pals ');
    // 31 digits is not a key: nothing can be sent.
    await u.type(screen.getByLabelText('Key (32 hex digits)'), SECRET.slice(0, 31).toUpperCase());
    expect(screen.getByText('A key is 32 hex digits.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add channel' })).toBeDisabled();
    await u.type(screen.getByLabelText('Key (32 hex digits)'), 'F');
    expect(screen.queryByText('A key is 32 hex digits.')).not.toBeInTheDocument();
    b.on('POST /channels', json(channelWrite({ status: 'applied', slot: 2 }, { ...ops, id: 'chan_demo_0009', name: 'Private Pals', can_share: true }), 201));
    await u.click(screen.getByRole('button', { name: 'Add channel' }));
    expect(await screen.findByText('Applied on the Companion.')).toBeInTheDocument();
    expect(screen.getByText('Add private channel Private Pals on Demo Companion')).toBeInTheDocument();

    const [post] = b.callsTo('POST /channels');
    expect(JSON.parse(post!.body!)).toEqual({ identity_id: 'ident_demo_0001', source: { kind: 'key', name: 'Private Pals', key: SECRET } });
    expect(screen.getByLabelText('Key (32 hex digits)')).toHaveValue('');
    expect(screen.getByLabelText('Name')).toHaveValue('');
    expect(keyInDom(SECRET)).toBe(false);
    expect(keyInDom(SECRET.toUpperCase())).toBe(false);
    for (const c of b.calls) expect(c.path).not.toContain(SECRET);
  });

  it('a name over 32 UTF-8 bytes is not sent', async () => {
    routes();
    const u = user();
    mount();
    await screen.findByRole('heading', { name: 'Add a channel' });
    await u.click(screen.getByRole('radio', { name: 'Private channel by name and key' }));
    // 17 two-byte characters: 17 characters, 34 bytes.
    await u.type(screen.getByLabelText('Name'), 'é'.repeat(17));
    await u.type(screen.getByLabelText('Key (32 hex digits)'), SECRET);
    expect(screen.getByText('A channel name is at most 32 bytes.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add channel' })).toBeDisabled();
    expect(writeCalls()).toEqual([]);
  });

  it('an unknown outcome waits for the user; Check again resends the same key and body, and the key stays out of the DOM', async () => {
    routes();
    const u = user();
    mount();
    await screen.findByRole('heading', { name: 'Add a channel' });
    b.on(
      'POST /channels',
      () => {
        throw new TypeError('Failed to fetch');
      },
      json(channelWrite({ status: 'applied', slot: 2 }), 200),
    );
    await u.click(screen.getByRole('radio', { name: 'Private channel by name and key' }));
    await u.type(screen.getByLabelText('Name'), 'Private Pals');
    await u.type(screen.getByLabelText('Key (32 hex digits)'), SECRET);
    await u.click(screen.getByRole('button', { name: 'Add channel' }));
    expect(await screen.findByText('Outcome unknown')).toBeInTheDocument();
    expect(keyInDom(SECRET)).toBe(false);
    // Never retried on its own.
    await tick(FOLLOW_FOR_MS);
    expect(b.count('POST /channels')).toBe(1);
    await u.click(screen.getByRole('button', { name: 'Check again' }));
    expect(await screen.findByText('Applied on the Companion.')).toBeInTheDocument();
    const posts = b.callsTo('POST /channels');
    expect(posts).toHaveLength(2);
    expect(posts[1]!.headers.get('Idempotency-Key')).toBe(posts[0]!.headers.get('Idempotency-Key'));
    expect(posts[1]!.body).toBe(posts[0]!.body);
    expect(keyInDom(SECRET)).toBe(false);
  });
});

describe('redeem an invite', () => {
  it('sends the pasted link, trimmed only', async () => {
    routes();
    const u = user();
    mount();
    await screen.findByRole('heading', { name: 'Add a channel' });
    b.on('POST /channels', json(channelWrite({ status: 'applied', slot: 1 }, { ...ops, can_share: false }), 201));
    await u.click(screen.getByRole('radio', { name: 'Invite link' }));
    await u.type(screen.getByLabelText('Paste the invite link'), `  ${invite.invite}  `);
    await u.click(screen.getByRole('button', { name: 'Redeem invite' }));
    expect(await screen.findByText('Applied on the Companion.')).toBeInTheDocument();
    expect(screen.getByText('Redeem an invite on Demo Companion')).toBeInTheDocument();
    expect(JSON.parse(b.callsTo('POST /channels')[0]!.body!)).toEqual({ identity_id: 'ident_demo_0001', source: { kind: 'invite', invite: invite.invite } });
    expect(screen.getByLabelText('Paste the invite link')).toHaveValue('');
  });

  it('an expired or used-up invite is refused with the contract message', async () => {
    routes();
    const u = user();
    mount();
    await screen.findByRole('heading', { name: 'Add a channel' });
    b.on('POST /channels', json({ code: 'not_found', message: 'No such invite: it is unknown, expired or used up.', request_id: 'r', retryable: false }, 404));
    await u.click(screen.getByRole('radio', { name: 'Invite link' }));
    await u.type(screen.getByLabelText('Paste the invite link'), invite.invite);
    await u.click(screen.getByRole('button', { name: 'Redeem invite' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Not done: No such invite: it is unknown, expired or used up.');
    await tick(FOLLOW_FOR_MS);
    expect(b.count('POST /channels')).toBe(1);
    expect(screen.queryByRole('button', { name: 'Check again' })).not.toBeInTheDocument();
  });
});

describe('leave a channel', () => {
  it('asks which Companion, names it in the confirmation, and DELETEs from that one only', async () => {
    routes({ idents: [...identities, second] });
    const u = user();
    mount();
    const row = await rowOf('Ops Channel');
    await u.click(within(row).getByRole('button', { name: 'Leave Ops Channel' }));
    const confirm = within(row).getByRole('group', { name: 'Confirm leaving Ops Channel' });
    expect(within(confirm).getByLabelText('Leave on the Companion of')).toHaveValue('');
    expect(within(confirm).getByRole('button', { name: 'Leave' })).toBeDisabled();
    expect(writeCalls()).toEqual([]);
    await u.selectOptions(within(confirm).getByLabelText('Leave on the Companion of'), second.id);
    expect(within(confirm).getByText(/Leave Ops Channel on the Companion of Second Companion\?/)).toBeInTheDocument();
    const key = `DELETE /channels/${ops.id}?identity_id=${second.id}`;
    b.on(key, json(channelWrite({ kind: 'channel_leave', identity_id: second.id, status: 'applied', target: { kind: 'channel', id: ops.id } }), 201));
    await u.click(within(confirm).getByRole('button', { name: 'Leave on Second Companion' }));
    expect(await screen.findByText('Applied on the Companion.')).toBeInTheDocument();
    const [del] = b.callsTo(key);
    expect(del!.headers.get('X-CSRF-Token')).toBe(CSRF);
    expect(del!.headers.get('Idempotency-Key')).toMatch(/^[0-9a-f-]{36}$/);
    expect(writeCalls()).toHaveLength(1);
    expect(screen.getByText('Leave Ops Channel on Second Companion')).toBeInTheDocument();
  });

  it('Cancel sends nothing; 403 public_channel_fixed shows the contract message', async () => {
    routes();
    const u = user();
    mount();
    const row = await rowOf('Demo Channel');
    await u.click(within(row).getByRole('button', { name: 'Leave Demo Channel' }));
    await u.click(within(row).getByRole('button', { name: 'Cancel' }));
    expect(writeCalls()).toEqual([]);
    await u.click(within(row).getByRole('button', { name: 'Leave Demo Channel' }));
    expect(within(row).getByText(/Leave Demo Channel on the Companion of Demo Companion\?/)).toBeInTheDocument();
    b.on(`DELETE /channels/${pub.id}?identity_id=ident_demo_0001`, json({ code: 'public_channel_fixed', message: 'The public channel stays in slot 0.', request_id: 'r', retryable: false }, 403));
    await u.click(within(row).getByRole('button', { name: 'Leave on Demo Companion' }));
    expect(await screen.findByText(/The public channel stays in slot 0\./)).toBeInTheDocument();
    expect(writeCalls()).toHaveLength(1);
  });
});

describe('share a channel', () => {
  it('is offered only where the Backend grants it, and shows the link, its expiry and its use limit; Copy uses the clipboard', async () => {
    routes();
    const writeText = vi.fn(async () => {});
    const u = user();
    // After setup: user-event installs its own clipboard stub.
    setClipboard({ writeText });
    mount();
    const pubRow = await rowOf('Demo Channel');
    expect(within(pubRow).queryByRole('button', { name: /^Share/ })).not.toBeInTheDocument();
    const row = await rowOf('Ops Channel');
    b.on(`POST /channels/${ops.id}/invites`, json({ ...invite, channel_id: ops.id }, 201), json({ ...invite, channel_id: ops.id, max_uses: 3 }, 201));
    await u.click(within(row).getByRole('button', { name: 'Share Ops Channel' }));
    const box = await within(row).findByRole('group', { name: 'Invite to Ops Channel' });
    expect(within(box).getByTestId('invite-link')).toHaveTextContent(invite.invite);
    const limits = within(box).getByTestId('invite-limits');
    expect(limits).toHaveTextContent(/^Expires .+\. Single use\.$/);
    expect(limits.textContent).toContain(new Date(invite.expires_at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }));
    const [call] = b.callsTo(`POST /channels/${ops.id}/invites`);
    expect(call!.headers.get('X-CSRF-Token')).toBe(CSRF);
    expect(call!.headers.get('Idempotency-Key')).toBeNull();

    await u.click(within(box).getByRole('button', { name: 'Copy link' }));
    expect(writeText).toHaveBeenCalledWith(invite.invite);
    expect(await within(box).findByText('Copied.')).toBeInTheDocument();

    await u.click(within(box).getByRole('button', { name: 'Done' }));
    expect(within(row).queryByRole('group', { name: 'Invite to Ops Channel' })).not.toBeInTheDocument();
    // Each Share mints a new invite.
    await u.click(within(row).getByRole('button', { name: 'Share Ops Channel' }));
    expect(await within(row).findByTestId('invite-limits')).toHaveTextContent('Up to 3 uses.');
    expect(b.count(`POST /channels/${ops.id}/invites`)).toBe(2);
    expect(b.calls.filter((c) => c.method === 'POST' && c.path === '/channels')).toEqual([]);
  });

  it('without a clipboard there is no Copy button; a refusal shows the contract message', async () => {
    routes();
    const u = user();
    setClipboard(undefined);
    mount();
    const row = await rowOf('Ops Channel');
    b.on(
      `POST /channels/${ops.id}/invites`,
      json({ code: 'throttled', message: 'Too many invites; try again shortly.', request_id: 'r', retryable: true }, 429),
      json(invite, 201),
    );
    await u.click(within(row).getByRole('button', { name: 'Share Ops Channel' }));
    expect(await within(row).findByTestId('channel-refused')).toHaveTextContent('Not shared: Too many invites; try again shortly.');
    expect(b.count(`POST /channels/${ops.id}/invites`)).toBe(1);
    await u.click(within(row).getByRole('button', { name: 'Share Ops Channel' }));
    await within(row).findByRole('group', { name: 'Invite to Ops Channel' });
    expect(within(row).queryByRole('button', { name: 'Copy link' })).not.toBeInTheDocument();
  });
});

describe('following a queued channel write', () => {
  it('completes under StrictMode: one read per interval, then applied with its slot', async () => {
    routes();
    const u = user();
    mount(true);
    b.on('POST /channels', json(channelWrite(), 201));
    b.on(WRITE, json(deviceWrite()), json(deviceWrite({ status: 'applied', slot: 3 })));
    await joinQuiet(u);
    await screen.findByText('Queued');
    expect(b.count('POST /channels')).toBe(1);
    await tick(FOLLOW_EVERY_MS);
    expect(b.count(WRITE)).toBe(1);
    await tick(FOLLOW_EVERY_MS);
    expect(await screen.findByText('Applied on the Companion.')).toBeInTheDocument();
    expect(screen.getByText(/In slot 3\./)).toBeInTheDocument();
    expect(b.count(WRITE)).toBe(2);
    await tick(FOLLOW_EVERY_MS * 3);
    expect(b.count(WRITE)).toBe(2);
  });

  it('stops when the page is left', async () => {
    routes();
    const u = user();
    const view = mount();
    b.on('POST /channels', json(channelWrite(), 201));
    b.on(WRITE, json(deviceWrite()));
    await joinQuiet(u);
    await screen.findByText('Queued');
    await tick(FOLLOW_EVERY_MS);
    expect(b.count(WRITE)).toBe(1);
    view.unmount();
    await tick(FOLLOW_FOR_MS);
    expect(b.count(WRITE)).toBe(1);
  });
});
