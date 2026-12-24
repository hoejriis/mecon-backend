import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../App';
import { AuthProvider } from '../auth/AuthContext';
import type { SendRequest } from '../api/types';
import { collectBlockers } from '../update/guards';
import { createBackend, fx, json, sessionWith, type Backend } from './backend';
import {
  attemptFor,
  channelConversation,
  channelMsgs,
  channels,
  contacts,
  deepConversation,
  dmConversation,
  dmMessages,
  envelope,
  identities,
  notFound404,
  olderConversation,
  page,
} from './m2';

let b: Backend;
const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const posted = () => b.callsTo('POST /send-attempts');
const sentIds = () => posted().map((c) => (JSON.parse(c.body!) as SendRequest).client_attempt_id);

function mount(path = '/chats') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AuthProvider>
        <App />
      </AuthProvider>
    </MemoryRouter>,
  );
}

function routes(over: { send?: 'available' | 'unavailable'; messaging?: 'available' | 'unavailable' } = {}) {
  b.on('GET /session', json(sessionWith({ messaging: over.messaging ?? 'available', send: over.send ?? 'available', events: 'unavailable' })));
  b.on('GET /conversations?limit=50', json(page([dmConversation, channelConversation], 'cur_2')));
  b.on('GET /conversations?cursor=cur_2&limit=50', json(page([olderConversation])));
  b.on('GET /identities', json(page(identities)));
  b.on('GET /channels', json(page(channels)));
  b.on(`GET /conversations/${dmConversation.id}/messages?limit=50`, json(page(dmMessages, 'old_1')));
  b.on(`GET /conversations/${dmConversation.id}/messages?cursor=old_1&limit=50`, json(page([{ ...dmMessages[1]!, message_id: 'msg_dm_0000', content: { kind: 'text', text: 'Much older' } }])));
  b.on(`GET /conversations/${channelConversation.id}/messages?limit=50`, json(page(channelMsgs.filter((m) => m.conversation_id === channelConversation.id))));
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

async function openDm(user: ReturnType<typeof userEvent.setup>) {
  mount();
  await user.click(await screen.findByRole('link', { name: /Demo Peer \(merged pair\)/ }));
  await screen.findByText('Hello from the peer');
}

describe('conversation list', () => {
  it('lists real conversations, filters them, and pages with next_cursor', async () => {
    routes();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount();
    expect(await screen.findByRole('link', { name: /Demo Peer \(merged pair\)/ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Demo Channel/ })).toBeInTheDocument();
    expect(screen.queryByText('Older Peer')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Unread' }));
    expect(screen.getByRole('link', { name: /Demo Peer/ })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Demo Channel/ })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'DMs' }));
    expect(screen.getByRole('link', { name: /Demo Peer/ })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Demo Channel/ })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Channels' }));
    expect(screen.getByRole('link', { name: /Demo Channel/ })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Demo Peer/ })).not.toBeInTheDocument();
    // A channel with no conversation is not listed while older pages remain: its conversation may be on one of them.
    expect(screen.queryByRole('link', { name: /Quiet Private Channel/ })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'All' }));
    await user.click(screen.getByRole('button', { name: 'Load more conversations' }));
    expect(await screen.findByRole('link', { name: /Older Peer/ })).toBeInTheDocument();
    // Every page loaded: a channel the user may read, with no conversation yet, is listed too.
    expect(screen.getByRole('link', { name: /Quiet Private Channel.*no messages yet/ })).toBeInTheDocument();
    expect(b.count('GET /conversations?cursor=cur_2&limit=50')).toBe(1);
    expect(screen.queryByRole('button', { name: 'Load more conversations' })).not.toBeInTheDocument();
    // a merged pair is one row: trust the server's ids
    expect(screen.getAllByRole('link', { name: /Demo Peer/ })).toHaveLength(1);
  });

  it('a channel whose conversation is on an older page is never listed as empty (Issue #295)', async () => {
    routes();
    // Page one holds only the DM; the channel's conversation comes on page two.
    b.on('GET /conversations?limit=50', json(page([dmConversation], 'cur_2')));
    b.on('GET /conversations?cursor=cur_2&limit=50', json(page([channelConversation, olderConversation])));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount();
    expect(await screen.findByRole('link', { name: /Demo Peer/ })).toBeInTheDocument();
    expect(screen.queryByText(/no messages yet/)).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Demo Channel/ })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Load more conversations' }));
    expect(await screen.findByRole('link', { name: /Older Peer/ })).toBeInTheDocument();
    // The channel is one row, its conversation, never an empty-channel row beside it.
    const demo = screen.getAllByRole('link', { name: /Demo Channel/ });
    expect(demo).toHaveLength(1);
    expect(demo[0]!).not.toHaveTextContent(/no messages yet/);
    expect(screen.getByRole('link', { name: /Quiet Private Channel.*no messages yet/ })).toBeInTheDocument();
  });

  it('puts each conversation on one row line: the whole title in the name, its kind and time beside it', async () => {
    routes();
    b.on('GET /conversations?limit=50', json(page([{ ...dmConversation, unread_count: 2, title: 'A synthetic peer whose name is far too long to fit on one phone-width row' }])));
    mount();
    const row = await screen.findByRole('link', { name: /far too long/ });
    expect(row).toHaveClass('row-line');
    const name = row.querySelector('.row-title');
    // Truncation is visual only: the full title stays in the document, and in the link's accessible name.
    expect(name?.textContent).toBe('A synthetic peer whose name is far too long to fit on one phone-width row');
    expect(row.querySelector('.row-meta')?.textContent).toMatch(/^Direct · /);
    expect(row.querySelectorAll('.row-title, .row-meta')).toHaveLength(2);
    // Read out, the title, its facts and the unread count are separate words, not run together.
    expect(row).toHaveAccessibleName(/^A synthetic peer whose name is far too long to fit on one phone-width row Direct · \S.* 2 unread$/);
  });

  it('keeps one list element when a conversation opens and closes, so the list never loses its place', async () => {
    routes();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount();
    await screen.findByRole('link', { name: /Demo Peer \(merged pair\)/ });
    const pane = screen.getByTestId('chats-list-pane');
    await user.click(screen.getByRole('link', { name: /Demo Peer \(merged pair\)/ }));
    await screen.findByText('Hello from the peer');
    expect(screen.getByTestId('chats-list-pane')).toBe(pane);
    await user.click(screen.getByRole('link', { name: /Demo Channel/ }));
    await screen.findByRole('heading', { name: 'Demo Channel' });
    expect(screen.getByTestId('chats-list-pane')).toBe(pane);
    await user.click(screen.getByRole('link', { name: 'Back to conversations' }));
    expect(await screen.findByText('Nothing selected.')).toBeInTheDocument();
    expect(screen.getByTestId('chats-list-pane')).toBe(pane);
  });

  it('says "Nothing selected." for a path below a conversation that no route serves', async () => {
    routes();
    mount(`/chats/c/${dmConversation.id}/extra`);
    await screen.findByRole('link', { name: /Demo Peer \(merged pair\)/ });
    expect(screen.getByText('Nothing selected.')).toBeInTheDocument();
  });

  it('makes no messaging request when the capability is unavailable, and says so', async () => {
    routes({ messaging: 'unavailable' });
    mount();
    expect(await screen.findByText('Messaging is not provided by this Backend yet.')).toBeInTheDocument();
    expect(b.calls.filter((c) => c.api && c.path !== '/session')).toEqual([]);
  });

  it('a 401 on the list takes the existing sign-out path', async () => {
    routes();
    b.on('GET /conversations?limit=50', json(fx.error401, 401));
    mount();
    expect(await screen.findByLabelText('Email address')).toBeInTheDocument();
  });
});

describe('event stream', () => {
  it('a session_revoked envelope takes the existing sign-out path and the stream is not reopened', async () => {
    routes();
    b.on('GET /session', json(sessionWith({ messaging: 'available', send: 'available', events: 'available' })));
    b.on('GET /events', () =>
      new Response(`data: ${JSON.stringify(envelope('session_revoked', 'evc_1'))}\n\n`, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    );
    mount();
    expect(await screen.findByLabelText('Email address')).toBeInTheDocument();
    await tick(60_000);
    expect(b.count('GET /events')).toBe(1);
  });
});

const throttled = () =>
  new Response(JSON.stringify({ code: 'throttled', message: 'busy', request_id: 'r', retryable: true }), {
    status: 429,
    headers: { 'Content-Type': 'application/json', 'Retry-After': '5' },
  });
const busyLine = 'The server is busy; trying again shortly.';

describe('load-more answered 429', () => {
  it('conversations: a busy line shows during the wait and goes once the older page arrives', async () => {
    routes();
    b.on('GET /conversations?cursor=cur_2&limit=50', throttled, json(page([olderConversation])));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount();
    await screen.findByRole('link', { name: /Demo Peer \(merged pair\)/ });
    expect(screen.queryByText(busyLine)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Load more conversations' }));
    expect(await screen.findByText(busyLine)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Loading…' })).toBeDisabled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5100);
    });
    expect(await screen.findByRole('link', { name: /Older Peer/ })).toBeInTheDocument();
    expect(screen.queryByText(busyLine)).not.toBeInTheDocument();
  });

  it('messages: a busy line shows during the wait and goes once the older page arrives', async () => {
    routes();
    b.on(`GET /conversations/${dmConversation.id}/messages?cursor=old_1&limit=50`, throttled, json(page([{ ...dmMessages[1]!, message_id: 'msg_dm_0000', content: { kind: 'text', text: 'Much older' } }], 'old_2')));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    await user.click(screen.getByRole('button', { name: 'Load older messages' }));
    expect(await screen.findByText(busyLine)).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5100);
    });
    expect(await screen.findByText('Much older')).toBeInTheDocument();
    expect(screen.queryByText(busyLine)).not.toBeInTheDocument();
  });
});

describe('conversation view', () => {
  it('shows history oldest-to-newest, with older pages on demand', async () => {
    routes();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    const list = screen.getByRole('list', { name: 'Messages' });
    const texts = within(list).getAllByText(/Earlier outbound|Hello from the peer/).map((e) => e.textContent);
    expect(texts).toEqual(['Earlier outbound', 'Hello from the peer']);
    await user.click(screen.getByRole('button', { name: 'Load older messages' }));
    expect(await screen.findByText('Much older')).toBeInTheDocument();
    expect(b.count(`GET /conversations/${dmConversation.id}/messages?cursor=old_1&limit=50`)).toBe(1);
  });

  it('a channel message with a null identity shows sender_label only', async () => {
    routes();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount();
    await user.click(await screen.findByRole('link', { name: /Demo Channel/ }));
    const msg = (await screen.findByText('Synthetic channel message')).closest('li')!;
    expect(msg).toHaveTextContent('Demo Sender');
    expect(msg).not.toHaveTextContent(/You|Demo Companion/);
  });

  it('offers only identities with can_send, and sends with the chosen one', async () => {
    routes();
    b.on('POST /send-attempts', (() => {
      const body = b.calls.at(-1)!.body;
      return new Response(JSON.stringify(attemptFor(body, 'queued')), { status: 201 });
    }));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    const select = screen.getByLabelText('Send as');
    const opts = within(select).getAllByRole('option').map((o) => o.textContent);
    expect(opts).toHaveLength(2);
    expect(opts.join()).not.toMatch(/Watch-only/);
    await user.selectOptions(select, 'ident_demo_0002');
    await user.type(screen.getByLabelText('Message'), 'hello there');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByText('Queued');
    const body = JSON.parse(posted()[0]!.body!) as SendRequest;
    expect(body).toMatchObject({ identity_id: 'ident_demo_0002', target: dmConversation.target, content: { kind: 'text', text: 'hello there' } });
    expect(body.client_draft_id).toBeTruthy();
    expect(posted()[0]!.headers.get('Idempotency-Key')).toBe(body.client_attempt_id);
  });

  it('no composer without the send capability, and no message text in web storage', async () => {
    routes({ send: 'unavailable' });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    expect(screen.getByText('Sending is not available')).toBeInTheDocument();
    expect(screen.queryByLabelText('Message')).not.toBeInTheDocument();
    expect(b.count('GET /send-attempts/x')).toBe(0);
  });
});

describe('conversation view: the thread changes height (a phone keyboard opens)', () => {
  // jsdom has no layout: a stub ResizeObserver stands in, and the thread's sizes are set by hand.
  function stubResize() {
    // Only an observed element reports a resize, as in a browser.
    const watching = new Set<() => void>();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly cb: () => void) {}
        observe() {
          watching.add(this.cb);
        }
        disconnect() {
          watching.delete(this.cb);
        }
      },
    );
    return () => watching.forEach((f) => f());
  }
  function sized(el: HTMLElement, scrollHeight: number, clientHeight: number) {
    Object.defineProperty(el, 'scrollHeight', { configurable: true, value: scrollHeight });
    Object.defineProperty(el, 'clientHeight', { configurable: true, value: clientHeight });
  }

  it('a reader at the newest message stays there when the thread gets shorter', async () => {
    routes();
    const resized = stubResize();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    const thread = document.querySelector<HTMLElement>('.chats .thread')!;
    sized(thread, 1000, 600);
    thread.scrollTop = 400; // at the bottom
    fireEvent.scroll(thread);
    sized(thread, 1000, 200); // the keyboard opens: the thread is shorter, its content is not
    act(() => resized());
    expect(thread.scrollTop).toBe(1000);
  });

  it('a reader in older history keeps their place when the thread gets shorter', async () => {
    routes();
    const resized = stubResize();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    const thread = document.querySelector<HTMLElement>('.chats .thread')!;
    sized(thread, 1000, 600);
    thread.scrollTop = 100; // reading older messages
    fireEvent.scroll(thread);
    sized(thread, 1000, 200);
    act(() => resized());
    expect(thread.scrollTop).toBe(100);
  });
});

describe('deep link to a conversation outside the loaded pages', () => {
  it('fetches it by id and shows its target and composer', async () => {
    routes();
    b.on(`GET /conversations/${deepConversation.id}`, json(deepConversation));
    b.on(`GET /conversations/${deepConversation.id}/messages?limit=50`, json(page([])));
    mount(`/chats/c/${deepConversation.id}`);
    expect(await screen.findByRole('heading', { name: 'Deep Link Peer' })).toBeInTheDocument();
    expect(await screen.findByLabelText('Message')).toBeInTheDocument();
    expect(screen.queryByText('Cannot reply here')).not.toBeInTheDocument();
    expect(b.count(`GET /conversations/${deepConversation.id}`)).toBe(1);
  });

  it('a 404 is an honest not-found state with no composer and no messages request', async () => {
    routes();
    b.on('GET /conversations/conv_missing', json(notFound404, 404));
    mount('/chats/c/conv_missing');
    expect(await screen.findByText('Conversation not found')).toBeInTheDocument();
    expect(screen.queryByLabelText('Message')).not.toBeInTheDocument();
    expect(b.calls.filter((c) => c.path.includes('conv_missing/messages'))).toEqual([]);
  });

  it('a listed conversation is not fetched by id', async () => {
    routes();
    b.on(`POST /conversations/${dmConversation.id}/read`, () => new Response(null, { status: 204 }));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    expect(b.calls.filter((c) => c.path === `/conversations/${dmConversation.id}`)).toEqual([]);
  });
});

describe('mark read', () => {
  const readKey = `POST /conversations/${dmConversation.id}/read`;

  it('opening a conversation with unread messages POSTs up_to the newest message once, with CSRF', async () => {
    routes();
    b.on(readKey, () => new Response(null, { status: 204 }));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    await waitFor(() => expect(b.count(readKey)).toBe(1));
    const call = b.callsTo(readKey)[0]!;
    expect(JSON.parse(call.body!)).toEqual({ up_to: 'msg_dm_0002' });
    expect(call.headers.get('X-CSRF-Token')).toBe('csrf_synthetic_0123456789abcdef');
    await tick(10_000);
    expect(b.count(readKey)).toBe(1);
  });

  it('is not sent when unread_count is 0', async () => {
    routes();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount();
    await user.click(await screen.findByRole('link', { name: /Demo Channel/ }));
    await screen.findByText('Synthetic channel message');
    await tick(5_000);
    expect(b.calls.filter((c) => c.path.endsWith('/read'))).toEqual([]);
  });

  it('a failure is non-fatal and never retried in a loop', async () => {
    routes();
    b.on(readKey, json({ code: 'unavailable', message: 'x', request_id: 'r', retryable: true }, 503));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    await waitFor(() => expect(b.count(readKey)).toBe(1));
    await tick(60_000);
    expect(b.count(readKey)).toBe(1);
    expect(screen.getByText('Hello from the peer')).toBeInTheDocument();
  });

  it('is not sent when messaging is unavailable', async () => {
    routes({ messaging: 'unavailable' });
    mount(`/chats/c/${dmConversation.id}`);
    await tick(2_000);
    expect(b.calls.filter((c) => c.api && c.path !== '/session')).toEqual([]);
  });
});

describe('send safety in the UI', () => {
  async function typeAndSend(user: ReturnType<typeof userEvent.setup>, text = 'hello there') {
    await user.type(screen.getByLabelText('Message'), text);
    await user.click(screen.getByRole('button', { name: 'Send' }));
  }

  it('an ambiguous POST shows "outcome unknown", never failed, re-POSTs only the SAME attempt, then waits for the user', async () => {
    routes();
    b.on('POST /send-attempts', () => {
      throw new TypeError('Failed to fetch');
    });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    await typeAndSend(user);
    await screen.findByText('Outcome unknown — not resent');
    await tick(10_000); // both automatic same-attempt re-POSTs have run
    expect(posted()).toHaveLength(3);
    expect(new Set(sentIds()).size).toBe(1);
    expect(new Set(posted().map((c) => c.headers.get('Idempotency-Key'))).size).toBe(1);
    expect(new Set(posted().map((c) => c.body)).size).toBe(1);
    expect(screen.queryByText(/^Failed$/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Not sent/)).not.toBeInTheDocument();
    await tick(60_000);
    expect(posted()).toHaveLength(3); // nothing more without a user action
    expect(new Set(sentIds()).size).toBe(1);
  });

  it('"Check status" re-POSTs the same attempt and learns it was accepted', async () => {
    routes();
    let n = 0;
    b.on('POST /send-attempts', () => {
      if (n++ < 3) throw new TypeError('Failed to fetch');
      return new Response(JSON.stringify(attemptFor(b.calls.at(-1)!.body, 'transmitted')), { status: 200 });
    });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    await typeAndSend(user);
    await tick(10_000);
    await user.click(await screen.findByRole('button', { name: 'Check status' }));
    await screen.findByText('Transmitted');
    expect(new Set(sentIds()).size).toBe(1);
    expect(posted()).toHaveLength(4);
  });

  it('"Send again" asks first, then uses a NEW attempt id for the same draft', async () => {
    routes();
    let n = 0;
    b.on('POST /send-attempts', () => {
      if (n++ < 3) throw new TypeError('Failed to fetch');
      return new Response(JSON.stringify(attemptFor(b.calls.at(-1)!.body, 'queued')), { status: 201 });
    });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    await typeAndSend(user);
    await tick(10_000);
    await user.click(await screen.findByRole('button', { name: 'Send again' }));
    expect(screen.getByText(/may already have been transmitted/)).toBeInTheDocument();
    expect(posted()).toHaveLength(3); // nothing sent by asking
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(posted()).toHaveLength(3);
    await user.click(screen.getByRole('button', { name: 'Send again' }));
    await user.click(screen.getByRole('button', { name: 'Send as a new attempt' }));
    await screen.findByText('Queued');
    const ids = sentIds();
    expect(new Set(ids).size).toBe(2);
    const bodies = posted().map((c) => JSON.parse(c.body!) as SendRequest);
    expect(bodies[3]!.client_attempt_id).not.toBe(bodies[0]!.client_attempt_id);
    expect(bodies[3]!.client_draft_id).toBe(bodies[0]!.client_draft_id);
    expect(bodies[3]!.content).toEqual(bodies[0]!.content);
  });

  it('a 409 is shown as an error and nothing is retried', async () => {
    routes();
    b.on('POST /send-attempts', json({ code: 'conflict', message: 'x', request_id: 'r', retryable: true }, 409));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    await typeAndSend(user);
    await screen.findByText(/internal error/);
    await tick(60_000);
    expect(posted()).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Send again' })).not.toBeInTheDocument();
  });

  it.each([400, 404])('a %i is a definite "Not sent", not an unknown outcome, and is not retried', async (status) => {
    routes();
    b.on('POST /send-attempts', json({ code: 'invalid', message: 'Refused', request_id: 'r', retryable: false }, status));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    await typeAndSend(user);
    await screen.findByText('Not sent');
    expect(screen.queryByText('Outcome unknown — not resent')).not.toBeInTheDocument();
    await tick(60_000);
    expect(posted()).toHaveLength(1);
  });

  it('403 sending_disabled is a definite "Not sent", is not retried, and refreshes the session', async () => {
    routes();
    b.on('POST /send-attempts', json({ code: 'sending_disabled', message: 'off', request_id: 'r', retryable: false }, 403));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    const sessionsBefore = b.calls.filter((c) => c.path === '/session').length;
    await typeAndSend(user);
    await screen.findByText('Not sent');
    await screen.findByText(/Sending is switched off on this Backend/);
    expect(screen.queryByText('Outcome unknown — not resent')).not.toBeInTheDocument();
    await tick(60_000);
    expect(posted()).toHaveLength(1);
    expect(b.calls.filter((c) => c.path === '/session').length).toBeGreaterThan(sessionsBefore);
  });

  it('a 503 is ambiguous: the SAME attempt is re-POSTed and the outcome is never shown as not sent', async () => {
    routes();
    b.on('POST /send-attempts', () => new Response('unavailable', { status: 503 }));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    await typeAndSend(user);
    await screen.findByText('Outcome unknown — not resent');
    await tick(10_000);
    expect(posted()).toHaveLength(3);
    expect(new Set(sentIds()).size).toBe(1);
    expect(screen.queryByText('Not sent')).not.toBeInTheDocument();
  });

  it('a 422 surfaces the server text and the message was not sent', async () => {
    routes();
    b.on('POST /send-attempts', json({ code: 'invalid', message: 'Text exceeds the radio limit', request_id: 'r', retryable: false }, 422));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    await typeAndSend(user, 'x'.repeat(10));
    await screen.findByText('Not sent');
    expect(screen.getByText(/Text exceeds the radio limit/)).toBeInTheDocument();
    expect(posted()).toHaveLength(1);
  });

  it('follows queued -> transmitted -> acked and labels acked as delivered to device, never read', async () => {
    routes();
    b.on('POST /send-attempts', (() => new Response(JSON.stringify(attemptFor(b.calls.at(-1)!.body, 'queued')), { status: 201 })));
    b.on('GET /send-attempts/att_srv_0001', () => new Response(JSON.stringify(attemptFor(posted()[0]!.body, 'transmitted')), { status: 200 }), () => new Response(JSON.stringify(attemptFor(posted()[0]!.body, 'acked')), { status: 200 }));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    await typeAndSend(user);
    await screen.findByText('Queued');
    await tick(4100);
    await screen.findByText('Transmitted');
    await tick(4100);
    const label = await screen.findByText('Delivered to device (acknowledged)');
    expect(label.textContent).not.toMatch(/read/i);
    expect(sentIds()).toHaveLength(1);
  });

  it('a device-reported unknown from the server is not shown as failed', async () => {
    routes();
    b.on('POST /send-attempts', (() => new Response(JSON.stringify(attemptFor(b.calls.at(-1)!.body, 'unknown')), { status: 201 })));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    await typeAndSend(user);
    await screen.findByText('Outcome unknown — not resent');
    expect(screen.queryByText(/Failed/)).not.toBeInTheDocument();
    expect(sentIds()).toHaveLength(1);
  });

  it('double-tapping Send creates one attempt', async () => {
    routes();
    b.on('POST /send-attempts', (() => new Response(JSON.stringify(attemptFor(b.calls.at(-1)!.body, 'queued')), { status: 201 })));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    await user.type(screen.getByLabelText('Message'), 'once');
    const send = screen.getByRole('button', { name: 'Send' });
    await user.dblClick(send);
    await screen.findByText('Queued');
    expect(posted()).toHaveLength(1);
  });

  it('keeps message text out of web storage', async () => {
    routes();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    await user.type(screen.getByLabelText('Message'), 'secret words');
    expect(JSON.stringify({ ...localStorage })).not.toMatch(/secret words/);
    expect(JSON.stringify({ ...sessionStorage })).not.toMatch(/secret words/);
    await waitFor(() => expect(screen.getByLabelText('Message')).toHaveValue('secret words'));
  });
});

describe('update guards from the messaging state', () => {
  it('counts a non-empty draft, then an in-flight attempt, and counts nothing for a blank draft', async () => {
    routes();
    b.on('POST /send-attempts', (() => new Response(JSON.stringify(attemptFor(b.calls.at(-1)!.body, 'queued')), { status: 201 })));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    expect(collectBlockers()).toMatchObject({ drafts: 0, uncertainAttempts: 0 });
    await user.type(screen.getByLabelText('Message'), '   ');
    expect(collectBlockers().drafts).toBe(0);
    await user.clear(screen.getByLabelText('Message'));
    await user.type(screen.getByLabelText('Message'), 'unsent words');
    expect(collectBlockers().drafts).toBe(1);
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByText('Queued');
    // the draft was consumed by the send; the queued attempt has no final outcome
    expect(collectBlockers()).toMatchObject({ drafts: 0, uncertainAttempts: 1 });
  });

  it('counts an ambiguous (unknown) attempt', async () => {
    routes();
    b.on('POST /send-attempts', (() => {
      throw new TypeError('Failed to fetch');
    }));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    await user.type(screen.getByLabelText('Message'), 'maybe sent');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByText('Outcome unknown — not resent');
    expect(collectBlockers().uncertainAttempts).toBe(1);
  });

  it('removes its guard when the messaging view unmounts', async () => {
    routes();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const r = mount();
    await user.click(await screen.findByRole('link', { name: /Demo Peer \(merged pair\)/ }));
    await user.type(await screen.findByLabelText('Message'), 'gone soon');
    expect(collectBlockers().drafts).toBe(1);
    r.unmount();
    expect(collectBlockers().drafts).toBe(0);
  });
});

describe('sent messages: whether anyone heard them', () => {
  const sent = (over: Partial<(typeof dmMessages)[number]> = {}) => ({
    message_id: 'msg_dm_sent_1',
    conversation_id: dmConversation.id,
    identity_id: 'ident_demo_0001',
    direction: 'outbound' as const,
    sender_label: null,
    source_path: 'backend' as const,
    observed_at: '2030-01-15T10:00:00Z',
    content: { kind: 'text' as const, text: 'Sent from the Reader' },
    attempt_id: 'att_srv_0001',
    packet_hash: '0123456789abcdef',
    heard: { count: 0, first_heard_at: null },
    ...over,
  });
  const withHistory = (messages: unknown[]) => {
    routes();
    b.on('GET /session', json(sessionWith({ messaging: 'available', send: 'available', events: 'unavailable', send_extensions: 'available' })));
    b.on(`GET /conversations/${dmConversation.id}/messages?limit=50`, json(page(messages as never[])));
  };
  const bubbleOf = (text: string) => screen.getByText(text).closest('li')!;
  const bubbles = (text: string) => screen.getAllByText(text);
  const open = async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount();
    await user.click(await screen.findByRole('link', { name: /Demo Peer \(merged pair\)/ }));
    await screen.findByText('Sent from the Reader');
    return user;
  };

  it('an unheard send reads "Sent · not heard by any observer yet"', async () => {
    withHistory([sent()]);
    await open();
    expect(bubbleOf('Sent from the Reader')).toHaveTextContent('Sent · not heard by any observer yet');
  });

  it('heard by 1 shows the count', async () => {
    withHistory([sent({ heard: { count: 1, first_heard_at: '2030-01-15T10:00:05Z' } })]);
    await open();
    expect(bubbleOf('Sent from the Reader')).toHaveTextContent('Sent · heard by 1');
    expect(bubbleOf('Sent from the Reader')).not.toHaveTextContent(/not heard/);
  });

  it('heard by 3', async () => {
    withHistory([sent({ heard: { count: 3, first_heard_at: '2030-01-15T10:00:05Z' } })]);
    await open();
    expect(bubbleOf('Sent from the Reader')).toHaveTextContent('Sent · heard by 3');
  });

  it('an echo raises the count on the same message and adds no second bubble', async () => {
    withHistory([sent({ heard: { count: 1, first_heard_at: '2030-01-15T10:00:05Z' } })]);
    const user = await open();
    expect(bubbleOf('Sent from the Reader')).toHaveTextContent('Sent · heard by 1');
    // The echo arrives: the same message_id now carries a higher count.
    withHistory([sent({ heard: { count: 2, first_heard_at: '2030-01-15T10:00:05Z' } })]);
    await user.click(screen.getByRole('link', { name: /Demo Channel/ }));
    await user.click(await screen.findByRole('link', { name: /Demo Peer \(merged pair\)/ }));
    await waitFor(() => expect(bubbleOf('Sent from the Reader')).toHaveTextContent('Sent · heard by 2'));
    expect(bubbles('Sent from the Reader')).toHaveLength(1);
  });

  it('a reload with no local state shows the history message alone', async () => {
    localStorage.clear();
    sessionStorage.clear();
    withHistory([sent({ heard: { count: 2, first_heard_at: '2030-01-15T10:00:05Z' } })]);
    await open();
    expect(bubbles('Sent from the Reader')).toHaveLength(1);
    expect(screen.queryByText(/not yet in history/)).not.toBeInTheDocument();
    expect(bubbleOf('Sent from the Reader')).toHaveTextContent('Sent · heard by 2');
    expect(screen.queryByText('Delivered to device (acknowledged)')).not.toBeInTheDocument();
  });

  it('a pending local bubble is replaced by its history message: one bubble', async () => {
    withHistory([sent()]);
    b.on('POST /send-attempts', () => new Response(JSON.stringify(attemptFor(b.calls.at(-1)!.body, 'transmitted')), { status: 201 }));
    const user = await open();
    await user.type(screen.getByLabelText('Message'), 'Sent from the Reader');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByText('Transmitted');
    expect(bubbles('Sent from the Reader').filter((e) => e.className.includes('msg-text'))).toHaveLength(1);
    expect(screen.queryByText(/not yet in history/)).not.toBeInTheDocument();
    expect(bubbleOf('Sent from the Reader')).toHaveTextContent('Sent · not heard by any observer yet');
  });

  it('a DM acked but not heard keeps the ack separate from heard', async () => {
    withHistory([sent()]);
    b.on('POST /send-attempts', () => new Response(JSON.stringify(attemptFor(b.calls.at(-1)!.body, 'acked')), { status: 201 }));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount();
    await user.click(await screen.findByRole('link', { name: /Demo Peer \(merged pair\)/ }));
    await screen.findByText('Sent from the Reader');
    await user.type(screen.getByLabelText('Message'), 'ping');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByText('Delivered to device (acknowledged)');
    expect(bubbleOf('Sent from the Reader')).toHaveTextContent('Delivered to device (acknowledged)');
    expect(bubbleOf('Sent from the Reader')).toHaveTextContent('Sent · not heard by any observer yet');
  });

  it('a DM heard but not acked shows heard and no ack', async () => {
    withHistory([sent({ heard: { count: 2, first_heard_at: '2030-01-15T10:00:05Z' } })]);
    b.on('POST /send-attempts', () => new Response(JSON.stringify(attemptFor(b.calls.at(-1)!.body, 'transmitted')), { status: 201 }));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount();
    await user.click(await screen.findByRole('link', { name: /Demo Peer \(merged pair\)/ }));
    await screen.findByText('Sent from the Reader');
    await user.type(screen.getByLabelText('Message'), 'ping');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByText('Transmitted');
    expect(bubbleOf('Sent from the Reader')).toHaveTextContent('Sent · heard by 2');
    expect(bubbleOf('Sent from the Reader')).toHaveTextContent('Transmitted');
    expect(bubbleOf('Sent from the Reader')).not.toHaveTextContent('Delivered to device (acknowledged)');
    expect(screen.queryByText('Delivered to device (acknowledged)')).not.toBeInTheDocument();
  });

  it('an inbound message never shows sent or heard text, even if heard is present', async () => {
    withHistory([sent(), sent({ message_id: 'msg_dm_in_1', direction: 'inbound', identity_id: null, sender_label: 'Peer', attempt_id: null, content: { kind: 'text', text: 'Inbound text' }, heard: { count: 4, first_heard_at: null } })]);
    await open();
    expect(bubbleOf('Inbound text')).not.toHaveTextContent(/Sent ·|heard by/);
  });

  it('an older Backend (no heard, no attempt_id) behaves as before', async () => {
    const old = sent();
    delete (old as Partial<typeof old>).heard;
    delete (old as Partial<typeof old>).packet_hash;
    delete (old as Partial<typeof old>).attempt_id;
    routes();
    b.on(`GET /conversations/${dmConversation.id}/messages?limit=50`, json(page([old] as never[])));
    b.on('POST /send-attempts', () => new Response(JSON.stringify(attemptFor(b.calls.at(-1)!.body, 'queued')), { status: 201 }));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await open();
    expect(bubbleOf('Sent from the Reader')).not.toHaveTextContent(/Sent ·|heard/);
    expect(bubbleOf('Sent from the Reader')).toHaveTextContent('via Backend');
    await user.type(screen.getByLabelText('Message'), 'pending text');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText(/You · not yet in history · via /)).toBeInTheDocument();
    expect(screen.queryByText(/heard/)).not.toBeInTheDocument();
  });

  it('a relayed message names the repeater beside the heard label', async () => {
    withHistory([sent({ relay_origin: { id: 'rly_1', label: 'North repeater' }, heard: { count: 3, first_heard_at: '2030-01-15T10:00:05Z' } } as never)]);
    await open();
    const t = bubbleOf('Sent from the Reader').textContent ?? '';
    expect(t).not.toMatch(/Sent · /);
    expect(t).toMatch(/ · via Backend · Sent via North repeater · heard by 3/);
  });

  it('a relayed message that nobody has heard still names the repeater', async () => {
    withHistory([sent({ relay_origin: { id: 'rly_1', label: 'North repeater' } } as never)]);
    await open();
    expect(bubbleOf('Sent from the Reader')).toHaveTextContent('Sent via North repeater · not heard by any observer yet');
  });

  it('a relayed message with no heard member still names the repeater', async () => {
    const m = sent({ relay_origin: { id: 'rly_1', label: 'North repeater' } } as never);
    delete (m as Partial<typeof m>).heard;
    withHistory([m]);
    await open();
    expect(bubbleOf('Sent from the Reader')).toHaveTextContent(/via Backend · Sent via North repeater/);
  });

  it('a message with relay_origin null (own Companion) is unchanged', async () => {
    withHistory([sent({ relay_origin: null, heard: { count: 2, first_heard_at: '2030-01-15T10:00:05Z' } } as never)]);
    await open();
    expect(bubbleOf('Sent from the Reader')).not.toHaveTextContent(/Sent via/);
    expect(bubbleOf('Sent from the Reader')).toHaveTextContent('via Backend · Sent · heard by 2');
  });

  it('an inbound message never shows a relay', async () => {
    withHistory([sent(), sent({ message_id: 'msg_dm_in_2', direction: 'inbound', identity_id: null, sender_label: 'Peer', attempt_id: null, content: { kind: 'text', text: 'Inbound text' }, relay_origin: { id: 'rly_1', label: 'North repeater' } } as never)]);
    await open();
    expect(bubbleOf('Inbound text')).not.toHaveTextContent(/Sent via/);
  });

  it('a pending relayed attempt shows where it is going and when a hold gives up', async () => {
    withHistory([sent()]);
    b.on('POST /send-attempts', () =>
      new Response(
        JSON.stringify(
          attemptFor(b.calls.at(-1)!.body, 'duty_held', 'device', {
            status_evidence: { source: 'device', detail: 'duty_cycle_hold: North repeater', relay_origin: { id: 'rly_1', label: 'North repeater' } },
            expires_at: '2030-01-15T11:00:00Z',
          } as never),
        ),
        { status: 201 },
      ),
    );
    const user = await open();
    await user.type(screen.getByLabelText('Message'), 'pending text');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText(/Waiting for airtime on North repeater\. It gives up at /)).toBeInTheDocument();
    expect(screen.getByTestId('attempt-relay')).toHaveTextContent('Going via North repeater.');
    expect(screen.queryByText(/duty_cycle_hold/)).not.toBeInTheDocument();
  });
});

describe('composer: the text budget', () => {
  const optionsPath = () =>
    `GET /send-options?${new URLSearchParams({ identity_id: dmConversation.identity_id!, target_kind: dmConversation.target.kind, target_id: dmConversation.target.id })}`;
  const options = (maxBytes: number) => ({
    identity_id: dmConversation.identity_id,
    target: dmConversation.target,
    send_authorization: 'authorized',
    scope_id: null,
    scopes: [],
    budget: { unit: 'bytes', encoding: 'utf-8', max_bytes: maxBytes, native_payload_bytes: maxBytes + 8, overhead: { sender_label_bytes: 4, scope_bytes: 0, framing_bytes: 4 } },
    paths: { backend: { state: 'available', reason: null }, direct: { state: 'not_permitted', device_id: null, reason: 'identity_device_absent' } },
    as_of: '2030-01-15T10:00:00Z',
  });
  function withExtensions() {
    routes();
    b.on('GET /session', json(sessionWith({ messaging: 'available', send: 'available', events: 'unavailable', send_extensions: 'available' })));
  }

  it('counts UTF-8 bytes down from the budget send-options states, and refuses a text over it without cutting it', async () => {
    withExtensions();
    b.on(optionsPath(), json(options(10)));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    expect(await screen.findByText('10 of 10 bytes left')).toBeInTheDocument();
    const box = screen.getByLabelText('Message');
    await user.type(box, 'æøå'); // 3 characters, 6 bytes
    expect(screen.getByText('4 of 10 bytes left')).toBeInTheDocument();
    await user.type(box, 'abcd');
    expect(screen.getByText('0 of 10 bytes left')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
    // The count is not announced on every key; only the move into "too long" is.
    expect(screen.getByText('0 of 10 bytes left')).not.toHaveAttribute('aria-live');
    expect(screen.queryByText('Too long to send.')).toBeNull();
    await user.type(box, 'e');
    expect(screen.getByText(/^1 byte too long \(10 at most\)\..*never cut or split/)).toBeInTheDocument();
    const alert = screen.getByText('Too long to send.');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(box).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    fireEvent.submit(box.closest('form')!); // Enter or a script: refused all the same
    await tick(100);
    expect(posted()).toHaveLength(0);
    expect(box).toHaveValue('æøåabcde'); // the draft is kept whole
    await user.type(box, 'f');
    expect(screen.getByText('Too long to send.')).toBe(alert); // still the one alert, not a new one per key
  });

  it('says the budget is unknown, and still sends, where the Backend does not serve send-options', async () => {
    routes();
    b.on('POST /send-attempts', () => new Response(JSON.stringify(attemptFor(b.calls.at(-1)!.body, 'queued')), { status: 201 }));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    expect(await screen.findByText('Budget unknown: this Backend does not state one.')).toBeInTheDocument();
    expect(b.calls.filter((c) => c.path.startsWith('/api/reader/v1/send-options'))).toHaveLength(0);
    // Pasted, not typed: 300 keystrokes re-render the composer 300 times and can outrun the test's time on a loaded runner.
    await user.click(screen.getByLabelText('Message'));
    await user.paste('x'.repeat(300));
    expect(screen.getByLabelText('Message')).toHaveValue('x'.repeat(300));
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await tick(100);
    expect(posted()).toHaveLength(1);
  });

  it('treats a 404 from send-options as not served, and any other failure as unknown', async () => {
    withExtensions();
    b.on(optionsPath(), json({ code: 'not_found', message: 'x', request_id: 'r1', retryable: false }, 404));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    expect(await screen.findByText('Budget unknown: this Backend does not state one.')).toBeInTheDocument();
  });

  it('says the budget is unknown when send-options fails, and asks again when the box gains focus', async () => {
    withExtensions();
    b.on(optionsPath(), json({ code: 'unavailable', message: 'x', request_id: 'r1', retryable: true }, 503), json(options(20)));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    expect(await screen.findByText('Budget unknown: the Backend could not be asked.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled(); // empty draft
    await user.click(screen.getByLabelText('Message'));
    expect(await screen.findByText('20 of 20 bytes left')).toBeInTheDocument();
  });
});

describe('composer: who sends and how', () => {
  const ext = (o: Partial<(typeof identities)[number]> & { id: string }) =>
    ({ display_name: o.id, public_key_prefix: 'a1b2c3', device_id: 'dev_demo_0001', can_send: true, primary: false, send_authorization: 'authorized', ...o }) as (typeof identities)[number];

  it('shows who sends and the path before anything is sent', async () => {
    routes();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    const summary = await screen.findByTestId('composer-summary');
    expect(summary).toHaveTextContent('From Demo Companion (a1b2c3) · Via the Backend');
    expect(posted()).toHaveLength(0);
  });

  it('never offers a receive-only identity, and starts with the primary where the conversation names none it can use', async () => {
    routes();
    b.on(
      'GET /identities',
      json(
        page([
          ext({ id: 'ident_demo_0001', display_name: 'Delegate', can_send: false, send_authorization: 'receive_only' }),
          ext({ id: 'ident_demo_0002', display_name: 'Own spare', public_key_prefix: 'd4e5f6' }),
          ext({ id: 'ident_demo_0004', display_name: 'Own primary', public_key_prefix: 'c0ffee', primary: true }),
        ]),
      ),
    );
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    const pick = await screen.findByRole('combobox', { name: 'Send as' });
    expect(within(pick).getAllByRole('option').map((o) => o.textContent)).toEqual(['Own spare (d4e5f6)', 'Own primary (c0ffee)']);
    expect(pick).toHaveValue('ident_demo_0004');
    expect(screen.getByTestId('composer-summary')).toHaveTextContent('From Own primary (c0ffee)');
  });

  it('asks who sends when the Backend marks no primary, and sends nothing until the user picks', async () => {
    routes();
    b.on(
      'GET /identities',
      json(
        page([
          ext({ id: 'ident_demo_0001', display_name: 'Delegate', can_send: false, send_authorization: 'receive_only' }),
          ext({ id: 'ident_demo_0002', display_name: 'Own one', public_key_prefix: 'd4e5f6' }),
        ]),
      ),
    );
    b.on('POST /send-attempts', () => new Response(JSON.stringify(attemptFor(b.calls.at(-1)!.body, 'queued')), { status: 201 }));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    const pick = await screen.findByRole('combobox', { name: 'Send as' });
    expect(pick).toHaveValue('');
    expect(screen.getByTestId('composer-summary')).toHaveTextContent('From nobody chosen yet');
    await user.type(screen.getByLabelText('Message'), 'hello');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    await user.selectOptions(pick, 'ident_demo_0002');
    expect(screen.getByTestId('composer-summary')).toHaveTextContent('From Own one (d4e5f6) · Via the Backend');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await tick(100);
    expect(posted()).toHaveLength(1);
    expect((JSON.parse(posted()[0]!.body!) as SendRequest).identity_id).toBe('ident_demo_0002');
  });
});

describe('composer: location share', () => {
  it('is shown as not available, with nothing to press, and a send carries text only', async () => {
    routes();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    expect(await screen.findByTestId('location-unavailable')).toHaveTextContent('Share location: not available yet. Messages from here never include your location.');
    expect(screen.queryByRole('button', { name: /location/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: /location/i })).not.toBeInTheDocument();
    await user.type(screen.getByLabelText('Message'), 'hi');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(posted()).toHaveLength(1));
    const body = JSON.parse(posted()[0]!.body!) as SendRequest;
    expect(body.content).toEqual({ kind: 'text', text: 'hi' });
  });
});

describe('composer: region scope', () => {
  const regional = { id: 'scp_regional', label: 'Regional (synthetic)', breadth: 1, default: true, wider_than_default: false };
  const wide = { id: 'scp_wide', label: 'Wide (synthetic)', breadth: 2, default: false, wider_than_default: true };
  const local = { id: 'scp_local', label: 'Local (synthetic)', breadth: 0, default: false, wider_than_default: false };
  const q = (scope?: string) =>
    `GET /send-options?${new URLSearchParams({
      identity_id: dmConversation.identity_id!,
      target_kind: dmConversation.target.kind,
      target_id: dmConversation.target.id,
      ...(scope ? { scope_id: scope } : {}),
    })}`;
  const opts = (scopeId: string, maxBytes = 80, scopes = [wide, regional, local]) => ({
    identity_id: dmConversation.identity_id,
    target: dmConversation.target,
    send_authorization: 'authorized',
    scope_id: scopeId,
    scopes,
    budget: { unit: 'bytes', encoding: 'utf-8', max_bytes: maxBytes, native_payload_bytes: maxBytes + 10, overhead: { sender_label_bytes: 4, scope_bytes: 2, framing_bytes: 4 } },
    paths: { backend: { state: 'available', reason: null }, direct: { state: 'not_permitted', device_id: null, reason: 'identity_device_absent' } },
    as_of: '2030-01-15T10:00:00Z',
  });
  function withScopes() {
    routes();
    b.on('GET /session', json(sessionWith({ messaging: 'available', send: 'available', events: 'unavailable', send_extensions: 'available' })));
    b.on(q(), json(opts('scp_regional')));
    b.on(q('scp_local'), json(opts('scp_local', 90)));
    b.on(q('scp_wide'), json(opts('scp_wide', 70)));
    b.on('POST /send-attempts', () => new Response(JSON.stringify(attemptFor(b.calls.at(-1)!.body, 'queued')), { status: 201 }));
  }
  const sentScope = (i = 0) => (JSON.parse(posted()[i]!.body!) as SendRequest).scope_id;

  it('starts at the default, shows it, and sends in exactly that scope', async () => {
    withScopes();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    const region = await screen.findByRole('combobox', { name: 'Region' });
    expect(within(region).getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Local (synthetic)',
      'Regional (synthetic) (default)',
      'Wide (synthetic) (wider than the default)',
    ]);
    expect(region).toHaveValue('scp_regional');
    expect(screen.getByTestId('composer-summary')).toHaveTextContent('Via the Backend · Region Regional (synthetic)');
    await user.type(screen.getByLabelText('Message'), 'hello');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await tick(100);
    expect(sentScope()).toBe('scp_regional');
  });

  it('a narrower scope needs no confirmation, and its own budget is counted', async () => {
    withScopes();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Region' }), 'scp_local');
    expect(await screen.findByText('90 of 90 bytes left')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).toBeNull();
    await user.type(screen.getByLabelText('Message'), 'hello');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await tick(100);
    expect(sentScope()).toBe('scp_local');
  });

  it('a pick that a later read no longer lists blocks the send; the wider default is not put in its place', async () => {
    withScopes();
    // An inconsistent Backend: the scoped read succeeds but stops listing the narrower pick.
    b.on(q('scp_local'), json(opts('scp_regional', 80, [wide, regional])));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Region' }), 'scp_local');
    expect(await screen.findByRole('alert')).toHaveTextContent('The region you picked is no longer offered. Choose another; nothing is sent until you do.');
    const region = screen.getByRole('combobox', { name: 'Region' });
    expect(region).toHaveValue('');
    expect(screen.getByTestId('composer-summary')).toHaveTextContent('Region not chosen');
    await user.type(screen.getByLabelText('Message'), 'hello');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    fireEvent.submit(screen.getByRole('button', { name: 'Send' }).closest('form')!); // a forced submit is refused too
    await tick(100);
    expect(posted()).toHaveLength(0);
    // The user picks again, and the send goes in exactly that scope.
    await user.selectOptions(region, 'scp_regional');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await tick(100);
    expect(sentScope()).toBe('scp_regional');
  });

  it('a scope wider than the default is sent only after the user confirms it', async () => {
    withScopes();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Region' }), 'scp_wide');
    expect(await screen.findByText('70 of 70 bytes left')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Message'), 'hello');
    const confirm = screen.getByRole('checkbox', { name: /Send in Wide \(synthetic\), wider than the default \(Regional \(synthetic\)\)/ });
    expect(confirm).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    fireEvent.submit(screen.getByLabelText('Message').closest('form')!);
    await tick(100);
    expect(posted()).toHaveLength(0);
    await user.click(confirm);
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await tick(100);
    expect(sentScope()).toBe('scp_wide');
  });

  it('a scope the Backend will not offer blocks the send instead of falling back to another', async () => {
    withScopes();
    b.on(q('scp_local'), json({ code: 'scope_not_available', message: 'x', request_id: 'r1', retryable: false }, 422));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Region' }), 'scp_local');
    expect(await screen.findByText(/This region is not available for this send\./)).toBeInTheDocument();
    await user.type(screen.getByLabelText('Message'), 'hello');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    fireEvent.submit(screen.getByLabelText('Message').closest('form')!);
    await tick(100);
    expect(posted()).toHaveLength(0);
  });

  it('shows no region where the Backend does not serve the extensions, and sends no scope', async () => {
    routes();
    b.on('POST /send-attempts', () => new Response(JSON.stringify(attemptFor(b.calls.at(-1)!.body, 'queued')), { status: 201 }));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await openDm(user);
    expect(screen.queryByRole('combobox', { name: 'Region' })).toBeNull();
    expect(screen.getByTestId('composer-summary')).not.toHaveTextContent('Region');
    await user.type(screen.getByLabelText('Message'), 'hello');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await tick(100);
    expect('scope_id' in (JSON.parse(posted()[0]!.body!) as SendRequest)).toBe(false);
  });
});

describe('a direct conversation is titled like its contact (Issue #532)', () => {
  it('the list and the heading use the contact\'s label, else its name, else the Backend title', async () => {
    routes();
    b.on('GET /contacts?limit=200', json(page([{ ...contacts[0]!, label: 'My label' }, contacts[1]!])));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount();
    const row = await screen.findByRole('link', { name: /My label/ });
    expect(screen.queryByRole('link', { name: /Demo Peer \(merged pair\)/ })).not.toBeInTheDocument();
    // A channel keeps the Backend's title.
    expect(screen.getByRole('link', { name: /Demo Channel/ })).toBeInTheDocument();
    await user.click(row);
    await screen.findByText('Hello from the peer');
    expect(screen.getByRole('heading', { name: /My label/ })).toBeInTheDocument();
  });

  it('with no label the contact\'s advertised name is used', async () => {
    routes();
    b.on('GET /contacts?limit=200', json(page(contacts)));
    mount();
    expect(await screen.findByRole('link', { name: /^Demo Peer(?! \(merged pair\))/ })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /merged pair/ })).not.toBeInTheDocument();
  });

  it('a session change does not read the lists again (Issue #532)', async () => {
    routes();
    b.on('GET /contacts?limit=200', json(page(contacts)));
    b.on('POST /send-attempts', json({ code: 'sending_disabled', message: 'off', request_id: 'r', retryable: false }, 403));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount();
    await user.click(await screen.findByRole('link', { name: /^Demo Peer/ }));
    await screen.findByText('Hello from the peer');
    await tick(1_000);
    const lists = () => [b.count('GET /contacts?limit=200'), b.count('GET /channels'), b.count('GET /identities')];
    const before = lists();
    // The refused send refreshes the session, which now says sending is off: the send action changes.
    b.on('GET /session', json(sessionWith({ messaging: 'available', send: 'unavailable', events: 'unavailable' })));
    await user.type(screen.getByLabelText('Message'), 'hello there');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByText('Not sent');
    await tick(10_000);
    expect(b.calls.filter((c) => c.path === '/session').length).toBeGreaterThan(1);
    expect(lists()).toEqual(before);
  });

  it('a contact the Reader has not loaded keeps the Backend title', async () => {
    routes();
    b.on('GET /contacts?limit=200', json(page([contacts[1]!])));
    mount();
    expect(await screen.findByRole('link', { name: /Demo Peer \(merged pair\)/ })).toBeInTheDocument();
  });
});

describe('a direct message to a contact with no conversation yet (Issue #529)', () => {
  const newPeer = { id: 'contact_demo_0009', display_name: 'New Peer', public_key_prefix: 'c3c3c3', kind: 'companion' as const, last_heard_at: null };
  const withContacts = () => {
    routes();
    b.on('GET /contacts?limit=200', json(page([...contacts, newPeer])));
  };

  it('opens from Contacts as an empty conversation with the composer, and the first send targets the contact', async () => {
    withContacts();
    b.on('POST /send-attempts', (() => {
      const body = b.calls.at(-1)!.body;
      return new Response(JSON.stringify(attemptFor(body, 'queued')), { status: 201 });
    }));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount('/chats/contacts');
    await user.click(await screen.findByRole('link', { name: 'Message New Peer' }));
    expect(await screen.findByLabelText('Message')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /New Peer/ })).toBeInTheDocument();
    expect(screen.queryByText(/not found/i)).not.toBeInTheDocument();
    expect(b.calls.some((c) => c.path.includes('/conversations/') && c.path.includes(newPeer.id))).toBe(false);
    await user.type(screen.getByLabelText('Message'), 'first hello');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByText('Queued');
    const body = JSON.parse(posted()[0]!.body!) as SendRequest;
    expect(body).toMatchObject({ target: { kind: 'contact', id: newPeer.id }, content: { kind: 'text', text: 'first hello' } });
  });

  it('opens the existing conversation for a contact already messaged', async () => {
    withContacts();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount('/chats/contacts');
    await user.click(await screen.findByRole('link', { name: 'Message Demo Peer' }));
    expect(await screen.findByText('Hello from the peer')).toBeInTheDocument();
  });

  it('opens a contact just added that the loaded list does not carry yet, from the link it came by', async () => {
    withContacts();
    const added = { ...newPeer, id: 'contact_demo_0010', display_name: 'Just Added' };
    render(
      <MemoryRouter initialEntries={[{ pathname: `/chats/contact/${added.id}`, state: { contact: added } }]}>
        <AuthProvider>
          <App />
        </AuthProvider>
      </MemoryRouter>,
    );
    expect(await screen.findByLabelText('Message')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Just Added/ })).toBeInTheDocument();
  });

  it('a link to a contact the account does not hold says so, with no composer', async () => {
    withContacts();
    mount('/chats/contact/contact_demo_0404');
    expect(await screen.findByText('Contact not available')).toBeInTheDocument();
    expect(screen.queryByLabelText('Message')).not.toBeInTheDocument();
  });
});
