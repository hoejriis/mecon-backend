import { useEffect } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ApiError, type ApiClient } from '../api/client';
import { AuthContext, type AuthValue } from '../auth/AuthContext';
import { sessionWith } from '../test/backend';
import { dmConversation, dmMessages, page } from '../test/m2';
import { MessagingProvider, useMessaging, type MessagingValue } from './MessagingContext';
import { MAX_CONSECUTIVE_FAILURES, MAX_RETRY_DELAY_MS, RefetchGate } from './refetchGate';

const WINDOW = 2000;
const latest: { current: MessagingValue | null } = { current: null };
const live = new Proxy({} as MessagingValue, {
  get: (_t, k) => (latest.current as unknown as Record<string | symbol, unknown>)[k],
});
function Probe() {
  const m = useMessaging();
  useEffect(() => {
    latest.current = m;
  });
  return null;
}

const enc = new TextEncoder();
let ctl: ReadableStreamDefaultController<Uint8Array>;
let evN = 0;
const listConversations = vi.fn();
const listMessages = vi.fn();
const refreshSession = vi.fn(async () => undefined);

function makeApi(): ApiClient {
  return {
    listConversations,
    listMessages,
    listIdentities: async () => page([]),
    listChannels: async () => page([]),
    listContacts: async () => page([]),
    openEvents: async () =>
      new Response(new ReadableStream<Uint8Array>({ start: (c) => void (ctl = c) }), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    sessionEnded: () => undefined,
  } as unknown as ApiClient;
}

function tree(props: { pollMs?: number; events?: 'available' | 'unavailable'; messaging?: 'available' | 'unavailable' } = {}, api = makeApi()) {
  const auth = {
    status: 'signedIn',
    session: sessionWith({ messaging: props.messaging ?? 'available', send: 'unavailable', events: props.events ?? 'available' }),
    api,
    refreshSession,
  } as unknown as AuthValue;
  return (
    <MemoryRouter>
      <AuthContext.Provider value={auth}>
        <MessagingProvider pollMs={props.pollMs ?? 0} retryDelaysMs={[]} refetchWindowMs={WINDOW}>
          <Probe />
        </MessagingProvider>
      </AuthContext.Provider>
    </MemoryRouter>
  );
}
function mount(props: { pollMs?: number; events?: 'available' | 'unavailable' } = {}) {
  return render(tree(props));
}

async function flush(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}
async function emit(kind: string) {
  const id = `ev_${++evN}`;
  const env = { event_id: id, kind, occurred_at: '2030-01-15T10:00:00Z', resource_id: null, version: 1 };
  ctl.enqueue(enc.encode(`id: ${id}\ndata: ${JSON.stringify(env)}\n\n`));
  await flush(0);
}
function setVisibility(v: 'hidden' | 'visible') {
  Object.defineProperty(document, 'visibilityState', { value: v, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
}
const listCalls = () => listConversations.mock.calls.length;
const msgCalls = () => listMessages.mock.calls.length;

async function start(openChat = true) {
  mount();
  await flush(0);
  if (openChat) {
    act(() => live.openConversation(dmConversation.id));
  }
  // The initial load, as the Chats page does.
  act(() => live.loadConversations());
  if (openChat) act(() => live.loadMessages(dmConversation.id));
  await flush(0);
  await flush(WINDOW + 1);
  listConversations.mockClear();
  listMessages.mockClear();
}

beforeEach(() => {
  vi.useFakeTimers();
  evN = 0;
  latest.current = null;
  refreshSession.mockClear();
  listConversations.mockReset().mockImplementation(async () => page([dmConversation]));
  listMessages.mockReset().mockImplementation(async () => page(dmMessages));
  setVisibility('visible');
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('live-event refetch gate', () => {
  it('100 message events in 1 s cause at most 2 list fetches and 2 messages fetches', async () => {
    await start();
    for (let i = 0; i < 100; i++) {
      await emit('message');
      await flush(10);
    }
    await flush(WINDOW + 1);
    expect(listCalls()).toBeGreaterThanOrEqual(1);
    expect(listCalls()).toBeLessThanOrEqual(2);
    expect(msgCalls()).toBeGreaterThanOrEqual(1);
    expect(msgCalls()).toBeLessThanOrEqual(2);
  });

  it('inside the window no second fetch starts, even once the first has ended', async () => {
    await start();
    await emit('message');
    expect(listCalls()).toBe(1);
    for (let i = 0; i < 20; i++) {
      await emit('conversation');
      await flush(50);
    }
    expect(listCalls()).toBe(1);
    expect(msgCalls()).toBe(1);
  });

  it('a burst while a fetch is in flight is served by exactly one trailing fetch', async () => {
    await start();
    let release: () => void = () => undefined;
    listConversations.mockImplementationOnce(() => new Promise((r) => (release = () => r(page([dmConversation])))));
    await emit('message');
    for (let i = 0; i < 50; i++) await emit('message');
    expect(listCalls()).toBe(1);
    release();
    await flush(0);
    expect(listCalls()).toBe(1);
    await flush(WINDOW + 1);
    expect(listCalls()).toBe(2);
    await flush(10 * WINDOW);
    expect(listCalls()).toBe(2);
  });

  it('an event after the window is not lost: the trailing fetch reads the state after it', async () => {
    await start();
    await emit('message');
    expect(listCalls()).toBe(1);
    const changed = { ...dmConversation, title: 'Changed after the burst' };
    listConversations.mockImplementation(async () => page([changed]));
    await flush(500);
    await emit('conversation'); // arrives inside the window
    expect(listCalls()).toBe(1);
    await flush(WINDOW);
    expect(listCalls()).toBe(2);
    expect(live.conversations.items[0]?.title).toBe('Changed after the burst');
    // and a later event, long after the window, is served at once
    await flush(5000);
    await emit('message');
    expect(listCalls()).toBe(3);
  });

  it('a hidden page makes no fetch; one fetch runs when it becomes visible', async () => {
    await start();
    setVisibility('hidden');
    for (let i = 0; i < 30; i++) await emit('message');
    await flush(10 * WINDOW);
    expect(listCalls()).toBe(0);
    expect(msgCalls()).toBe(0);
    setVisibility('visible');
    await flush(0);
    expect(listCalls()).toBe(1);
    expect(msgCalls()).toBe(1);
    setVisibility('hidden');
    setVisibility('visible');
    await flush(10 * WINDOW);
    expect(listCalls()).toBe(1); // nothing was dirty
  });

  it('a resync resets everything once, with no duplicate trailing fetch', async () => {
    await start();
    await emit('message');
    await emit('message'); // dirty, waiting for the window
    expect(listCalls()).toBe(1);
    listConversations.mockClear();
    listMessages.mockClear();
    await emit('resync_required');
    expect(refreshSession).toHaveBeenCalledTimes(1);
    expect(listCalls()).toBe(1);
    expect(msgCalls()).toBe(1);
    await flush(10 * WINDOW);
    expect(listCalls()).toBe(1);
    expect(msgCalls()).toBe(1);
    expect(live.conversations.status).toBe('ready');
  });

  it('opening Chats and load-more fetch at once, inside a window', async () => {
    mount();
    await flush(0);
    act(() => live.loadConversations());
    await flush(0);
    expect(listCalls()).toBe(1);
    listConversations.mockImplementation(async (o: { cursor: string | null }) =>
      o.cursor ? page([{ ...dmConversation, id: 'conv_older' }]) : page([dmConversation], 'cur_2'),
    );
    act(() => live.loadConversations()); // a second open of the page, 0 ms after the first ended
    await flush(0);
    expect(listCalls()).toBe(2);
    act(() => live.loadMoreConversations());
    await flush(0);
    expect(listCalls()).toBe(3);
    expect(listConversations.mock.calls[2]?.[0]).toMatchObject({ cursor: 'cur_2' });
  });

  it('pollMs 0 and no live stream: no automatic fetch at all', async () => {
    mount({ events: 'unavailable' });
    await flush(60_000);
    expect(listCalls()).toBe(0);
    expect(msgCalls()).toBe(0);
  });
});

describe('simulated burst (one tab, fake clock, mocked Backend)', () => {
  it('1000 events over 60 s', async () => {
    await start();
    for (let i = 0; i < 1000; i++) {
      await emit('message');
      await flush(60);
    }
    await flush(WINDOW + 1);
    console.log(`SIMULATED 1000 events/60 s: list fetches=${listCalls()} messages fetches=${msgCalls()}`);
    expect(listCalls()).toBeLessThanOrEqual(31);
    expect(msgCalls()).toBeLessThanOrEqual(31);
  });
});

describe('429 on a gated fetch', () => {
  const tooMany = (retryAfterMs: number | null) =>
    new ApiError(429, { code: 'rate_limited', message: 'x', request_id: 'r', retryable: true }, 'x', retryAfterMs);

  it('keeps the items, shows no error, and retries once after the window', async () => {
    await start();
    await emit('message');
    expect(live.conversations.items).toHaveLength(1);
    listConversations.mockClear();
    listMessages.mockClear();
    await flush(WINDOW + 1);
    listConversations.mockRejectedValueOnce(tooMany(null));
    listMessages.mockRejectedValueOnce(tooMany(null));
    await emit('message');
    expect(listCalls()).toBe(1);
    expect(live.conversations.status).toBe('ready');
    expect(live.conversations.error).toBeNull();
    expect(live.conversations.items).toHaveLength(1);
    expect(live.messagesFor(dmConversation.id).status).toBe('ready');
    expect(live.messagesFor(dmConversation.id).error).toBeNull();
    await flush(WINDOW - 1);
    expect(listCalls()).toBe(1);
    await flush(2);
    expect(listCalls()).toBe(2);
    expect(msgCalls()).toBe(2);
    await flush(10 * WINDOW);
    expect(listCalls()).toBe(2);
  });

  it('honours Retry-After when it is longer than the window', async () => {
    await start();
    listConversations.mockRejectedValueOnce(tooMany(7000));
    await emit('message');
    expect(listCalls()).toBe(1);
    await flush(6900);
    expect(listCalls()).toBe(1);
    await flush(200);
    expect(listCalls()).toBe(2);
  });

  it('a 429 with nothing loaded yet is not an error state either', async () => {
    mount();
    await flush(0);
    listConversations.mockRejectedValueOnce(tooMany(null));
    act(() => live.loadConversations());
    await flush(0);
    expect(live.conversations.status).not.toBe('error');
    expect(live.conversations.error).toBeNull();
    await flush(WINDOW + 1);
    expect(listCalls()).toBe(2);
    expect(live.conversations.status).toBe('ready');
  });
});

describe('load-more and refresh do not drop each other', () => {
  const older = { ...dmConversation, id: 'conv_older', title: 'Older' };
  const changed = { ...dmConversation, title: 'Changed' };
  async function withCursor() {
    await start();
    listConversations.mockImplementation(async (o: { cursor: string | null }) =>
      o.cursor ? page([older]) : page([dmConversation], 'cur_2'),
    );
    act(() => live.loadConversations());
    await flush(WINDOW + 1);
    expect(live.conversations.nextCursor).toBe('cur_2');
    listConversations.mockClear();
  }

  it('a load-more during a gated refresh: both results land', async () => {
    await withCursor();
    let release: () => void = () => undefined;
    listConversations.mockImplementationOnce(() => new Promise((r) => (release = () => r(page([changed], 'cur_2')))));
    await emit('message'); // the refresh is in flight
    act(() => live.loadMoreConversations());
    await flush(0);
    expect(live.conversations.items.map((c) => c.id)).toContain('conv_older');
    release();
    await flush(0);
    expect(live.conversations.items.find((c) => c.id === dmConversation.id)?.title).toBe('Changed');
    expect(live.conversations.items.map((c) => c.id)).toContain('conv_older');
    expect(live.conversations.loadingMore).toBe(false);
  });

  it('a refresh during a slow load-more: both results land', async () => {
    await withCursor();
    let release: () => void = () => undefined;
    listConversations.mockImplementationOnce(() => new Promise((r) => (release = () => r(page([older])))));
    act(() => live.loadMoreConversations());
    await flush(0);
    expect(live.conversations.loadingMore).toBe(true);
    listConversations.mockImplementationOnce(async () => page([changed], 'cur_2'));
    await emit('message');
    expect(live.conversations.loadingMore).toBe(true); // the refresh does not end the load-more
    release();
    await flush(0);
    expect(live.conversations.items.find((c) => c.id === dmConversation.id)?.title).toBe('Changed');
    expect(live.conversations.items.map((c) => c.id)).toContain('conv_older');
    expect(live.conversations.loadingMore).toBe(false);
  });

  it('a resync drops a load-more that was in flight', async () => {
    await withCursor();
    let release: () => void = () => undefined;
    listConversations.mockImplementationOnce(() => new Promise((r) => (release = () => r(page([older])))));
    act(() => live.loadMoreConversations());
    await flush(0);
    await emit('resync_required');
    release();
    await flush(0);
    expect(live.conversations.items.map((c) => c.id)).not.toContain('conv_older');
    expect(live.conversations.status).toBe('ready');
  });

  it('messages: a resync drops a load-more that was in flight', async () => {
    await start();
    const oldMsg = { ...dmMessages[0]!, message_id: 'msg_older', observed_at: '2030-01-01T00:00:00Z' };
    listMessages.mockImplementation(async () => page(dmMessages, 'old_1'));
    act(() => live.loadMessages(dmConversation.id));
    await flush(WINDOW + 1);
    let release: () => void = () => undefined;
    listMessages.mockImplementationOnce(() => new Promise((r) => (release = () => r(page([oldMsg])))));
    act(() => live.loadOlderMessages(dmConversation.id));
    await flush(0);
    await emit('resync_required');
    release();
    await flush(0);
    expect(live.messagesFor(dmConversation.id).items.map((m) => m.message_id)).not.toContain('msg_older');
  });

  it('load-more with no cursor does not set loadingMore', async () => {
    await start();
    expect(live.conversations.nextCursor).toBeNull();
    act(() => live.loadMoreConversations());
    await flush(0);
    expect(live.conversations.loadingMore).toBe(false);
    expect(listCalls()).toBe(0);
  });

  it('messages: a load-more and a gated refresh drop neither', async () => {
    await start();
    const oldMsg = { ...dmMessages[0]!, message_id: 'msg_older', observed_at: '2030-01-01T00:00:00Z' };
    listMessages.mockImplementation(async (_id: string, o: { cursor: string | null }) =>
      o.cursor ? page([oldMsg]) : page(dmMessages, 'old_1'),
    );
    act(() => live.loadMessages(dmConversation.id));
    await flush(WINDOW + 1);
    let release: () => void = () => undefined;
    listMessages.mockImplementationOnce(() => new Promise((r) => (release = () => r(page([oldMsg])))));
    act(() => live.loadOlderMessages(dmConversation.id));
    await flush(0);
    await emit('message'); // a refresh runs while the load-more is slow
    expect(live.messagesFor(dmConversation.id).loadingMore).toBe(true);
    release();
    await flush(0);
    expect(live.messagesFor(dmConversation.id).items.map((m) => m.message_id)).toContain('msg_older');
    expect(live.messagesFor(dmConversation.id).loadingMore).toBe(false);
  });
});

describe('load-more answered 429', () => {
  const tooMany = (retryAfterMs: number | null) =>
    new ApiError(429, { code: 'rate_limited', message: 'x', request_id: 'r', retryable: true }, 'x', retryAfterMs);
  const older = { ...dmConversation, id: 'conv_older', title: 'Older' };
  const oldMsg = { ...dmMessages[0]!, message_id: 'msg_older', observed_at: '2030-01-01T00:00:00Z' };
  const ids = () => live.conversations.items.map((c) => c.id);
  const msgIds = () => live.messagesFor(dmConversation.id).items.map((m) => m.message_id);

  async function convCursor() {
    await start();
    listConversations.mockImplementation(async (o: { cursor: string | null }) =>
      o.cursor ? page([older]) : page([dmConversation], 'cur_2'),
    );
    act(() => live.loadConversations());
    await flush(WINDOW + 1);
    listConversations.mockClear();
  }
  async function msgCursor() {
    await start();
    listMessages.mockImplementation(async (_id: string, o: { cursor: string | null }) =>
      o.cursor ? page([oldMsg]) : page(dmMessages, 'old_1'),
    );
    act(() => live.loadMessages(dmConversation.id));
    await flush(WINDOW + 1);
    listMessages.mockClear();
  }

  it('conversations: 429 then 200 shows the older page without a second tap, no error meanwhile', async () => {
    await convCursor();
    listConversations.mockRejectedValueOnce(tooMany(null));
    act(() => live.loadMoreConversations());
    await flush(0);
    expect(listCalls()).toBe(1);
    expect(live.conversations.loadingMore).toBe(true);
    expect(live.conversations.error).toBeNull();
    await flush(WINDOW - 1);
    expect(listCalls()).toBe(1);
    expect(live.conversations.loadingMore).toBe(true);
    expect(live.conversations.error).toBeNull();
    await flush(2);
    expect(listCalls()).toBe(2);
    expect(ids()).toContain('conv_older');
    expect(live.conversations.loadingMore).toBe(false);
    expect(live.conversations.error).toBeNull();
    await flush(10 * WINDOW);
    expect(listCalls()).toBe(2);
  });

  it('conversations: the retry waits for Retry-After', async () => {
    await convCursor();
    listConversations.mockRejectedValueOnce(tooMany(7000));
    act(() => live.loadMoreConversations());
    await flush(6900);
    expect(listCalls()).toBe(1);
    await flush(200);
    expect(listCalls()).toBe(2);
    expect(ids()).toContain('conv_older');
  });

  it('conversations: a long Retry-After is capped at the gate cap', async () => {
    await convCursor();
    listConversations.mockRejectedValueOnce(tooMany(10 * MAX_RETRY_DELAY_MS));
    act(() => live.loadMoreConversations());
    await flush(MAX_RETRY_DELAY_MS - 100);
    expect(listCalls()).toBe(1);
    await flush(200);
    expect(listCalls()).toBe(2);
    expect(ids()).toContain('conv_older');
  });

  it('conversations: 429 twice shows the failure affordance, and a tap loads again', async () => {
    await convCursor();
    listConversations.mockRejectedValueOnce(tooMany(null)).mockRejectedValueOnce(tooMany(null));
    act(() => live.loadMoreConversations());
    await flush(WINDOW + 1);
    expect(listCalls()).toBe(2);
    expect(live.conversations.loadingMore).toBe(false);
    expect(live.conversations.error).not.toBeNull();
    expect(live.conversations.status).toBe('ready');
    expect(ids()).not.toContain('conv_older');
    await flush(10 * WINDOW);
    expect(listCalls()).toBe(2); // no third attempt by itself
    act(() => live.loadMoreConversations());
    await flush(0);
    expect(ids()).toContain('conv_older');
    expect(live.conversations.error).toBeNull();
  });

  it('conversations: a 429 then another failure shows the failure affordance', async () => {
    await convCursor();
    listConversations.mockRejectedValueOnce(tooMany(null)).mockRejectedValueOnce(new Error('offline'));
    act(() => live.loadMoreConversations());
    await flush(WINDOW + 1);
    expect(live.conversations.loadingMore).toBe(false);
    expect(live.conversations.error).not.toBeNull();
  });

  it('conversations: a non-429 failure is not retried', async () => {
    await convCursor();
    listConversations.mockRejectedValueOnce(new Error('offline'));
    act(() => live.loadMoreConversations());
    await flush(10 * WINDOW);
    expect(listCalls()).toBe(1);
    expect(live.conversations.error).not.toBeNull();
  });

  it('conversations: a reset during the wait cancels the retry, with no stale write', async () => {
    await convCursor();
    listConversations.mockRejectedValueOnce(tooMany(null));
    act(() => live.loadMoreConversations());
    await flush(0);
    listConversations.mockImplementation(async () => page([dmConversation]));
    await emit('resync_required');
    const afterReset = listCalls();
    await flush(10 * WINDOW);
    expect(listCalls()).toBe(afterReset); // the pending retry never fetched
    expect(ids()).not.toContain('conv_older');
    expect(live.conversations.loadingMore).toBe(false);
  });

  it('conversations: a new load-more during the wait replaces the pending retry', async () => {
    await convCursor();
    listConversations.mockRejectedValueOnce(tooMany(null));
    act(() => live.loadMoreConversations());
    await flush(0);
    act(() => live.loadMoreConversations());
    await flush(0);
    expect(listCalls()).toBe(2);
    expect(ids()).toContain('conv_older');
    await flush(10 * WINDOW);
    expect(listCalls()).toBe(2); // the first call's retry did not fire
  });

  it('conversations: messaging becoming unavailable during the wait cancels the retry', async () => {
    const api = makeApi();
    const view = render(tree({}, api));
    await flush(0);
    listConversations.mockImplementation(async (o: { cursor: string | null }) =>
      o.cursor ? page([older]) : page([dmConversation], 'cur_2'),
    );
    act(() => live.loadConversations());
    await flush(WINDOW + 1);
    listConversations.mockClear();
    listConversations.mockRejectedValueOnce(tooMany(null));
    act(() => live.loadMoreConversations());
    await flush(0);
    view.rerender(tree({ messaging: 'unavailable' }, api));
    await flush(10 * WINDOW);
    expect(listCalls()).toBe(1);
    expect(live.conversations.items).toHaveLength(0);
    expect(live.conversations.error).toBeNull();
  });

  it('messages: 429 then 200 shows the older page without a second tap', async () => {
    await msgCursor();
    listMessages.mockRejectedValueOnce(tooMany(null));
    act(() => live.loadOlderMessages(dmConversation.id));
    await flush(0);
    expect(msgCalls()).toBe(1);
    expect(live.messagesFor(dmConversation.id).loadingMore).toBe(true);
    expect(live.messagesFor(dmConversation.id).error).toBeNull();
    await flush(WINDOW - 1);
    expect(msgCalls()).toBe(1);
    await flush(2);
    expect(msgCalls()).toBe(2);
    expect(msgIds()).toContain('msg_older');
    expect(live.messagesFor(dmConversation.id).loadingMore).toBe(false);
    await flush(10 * WINDOW);
    expect(msgCalls()).toBe(2);
  });

  it('messages: the retry waits for Retry-After', async () => {
    await msgCursor();
    listMessages.mockRejectedValueOnce(tooMany(7000));
    act(() => live.loadOlderMessages(dmConversation.id));
    await flush(6900);
    expect(msgCalls()).toBe(1);
    await flush(200);
    expect(msgCalls()).toBe(2);
  });

  it('messages: a long Retry-After is capped at the gate cap', async () => {
    await msgCursor();
    listMessages.mockRejectedValueOnce(tooMany(10 * MAX_RETRY_DELAY_MS));
    act(() => live.loadOlderMessages(dmConversation.id));
    await flush(MAX_RETRY_DELAY_MS - 100);
    expect(msgCalls()).toBe(1);
    await flush(200);
    expect(msgCalls()).toBe(2);
    expect(msgIds()).toContain('msg_older');
  });

  it('messages: 429 twice shows the failure affordance', async () => {
    await msgCursor();
    listMessages.mockRejectedValueOnce(tooMany(null)).mockRejectedValueOnce(tooMany(null));
    act(() => live.loadOlderMessages(dmConversation.id));
    await flush(WINDOW + 1);
    expect(msgCalls()).toBe(2);
    const m = live.messagesFor(dmConversation.id);
    expect(m.loadingMore).toBe(false);
    expect(m.error).not.toBeNull();
    expect(m.status).toBe('ready');
    await flush(10 * WINDOW);
    expect(msgCalls()).toBe(2);
  });

  it('messages: a non-429 failure is not retried', async () => {
    await msgCursor();
    listMessages.mockRejectedValueOnce(new Error('offline'));
    act(() => live.loadOlderMessages(dmConversation.id));
    await flush(10 * WINDOW);
    expect(msgCalls()).toBe(1);
    expect(live.messagesFor(dmConversation.id).error).not.toBeNull();
  });

  it('messages: a reset during the wait cancels the retry, with no stale write', async () => {
    await msgCursor();
    listMessages.mockRejectedValueOnce(tooMany(null));
    act(() => live.loadOlderMessages(dmConversation.id));
    await flush(0);
    listMessages.mockImplementation(async () => page(dmMessages));
    await emit('resync_required');
    const afterReset = msgCalls();
    await flush(10 * WINDOW);
    expect(msgCalls()).toBe(afterReset);
    expect(msgIds()).not.toContain('msg_older');
  });

  it('messages: a new load-more during the wait replaces the pending retry', async () => {
    await msgCursor();
    listMessages.mockRejectedValueOnce(tooMany(null));
    act(() => live.loadOlderMessages(dmConversation.id));
    await flush(0);
    act(() => live.loadOlderMessages(dmConversation.id));
    await flush(0);
    expect(msgCalls()).toBe(2);
    expect(msgIds()).toContain('msg_older');
    await flush(10 * WINDOW);
    expect(msgCalls()).toBe(2);
  });

  it('a refresh answered 429 is still kept quiet and retried by the gate, not as a load-more', async () => {
    await convCursor();
    listConversations.mockRejectedValueOnce(tooMany(null));
    await emit('message');
    expect(listCalls()).toBe(1);
    expect(live.conversations.error).toBeNull();
    await flush(WINDOW + 1);
    expect(listCalls()).toBe(2);
    expect(live.conversations.error).toBeNull();
  });
});

describe('failed gated fetches', () => {
  const down = () => new ApiError(503, { code: 'unavailable', message: 'x', request_id: 'r', retryable: true }, 'x');

  it('a 5xx keeps the items and is retried once after the window', async () => {
    await start();
    listConversations.mockRejectedValueOnce(down());
    listMessages.mockRejectedValueOnce(down());
    await emit('message');
    expect(listCalls()).toBe(1);
    expect(live.conversations.items).toHaveLength(1);
    expect(live.messagesFor(dmConversation.id).items.length).toBeGreaterThan(0);
    await flush(WINDOW - 1);
    expect(listCalls()).toBe(1);
    await flush(2);
    expect(listCalls()).toBe(2);
    expect(msgCalls()).toBe(2);
    expect(live.conversations.error).toBeNull();
    await flush(10 * WINDOW);
    expect(listCalls()).toBe(2);
  });

  it('a network error is retried the same way', async () => {
    await start();
    listConversations.mockRejectedValueOnce(new TypeError('network'));
    await emit('message');
    await flush(WINDOW + 1);
    expect(listCalls()).toBe(2);
    expect(live.conversations.status).toBe('ready');
    expect(live.conversations.error).toBeNull();
  });

  it('stops after consecutive failures; the next event or a visible poke starts again', async () => {
    await start();
    listConversations.mockRejectedValue(down());
    await emit('message');
    await flush(20 * WINDOW);
    expect(listCalls()).toBe(MAX_CONSECUTIVE_FAILURES);
    await flush(100 * WINDOW);
    expect(listCalls()).toBe(MAX_CONSECUTIVE_FAILURES);
    await emit('message');
    await flush(20 * WINDOW);
    expect(listCalls()).toBe(2 * MAX_CONSECUTIVE_FAILURES);
    setVisibility('hidden');
    setVisibility('visible');
    await flush(20 * WINDOW);
    expect(listCalls()).toBe(3 * MAX_CONSECUTIVE_FAILURES);
  });
});

describe('RefetchGate', () => {
  it('a second request during the window is served by one trailing fetch, not at once', async () => {
    const g = new RefetchGate({ windowMs: 100, hidden: () => false });
    const fn = vi.fn(async () => undefined);
    g.request(fn);
    g.request(fn);
    await flush(0);
    await flush(1000);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('a fetch superseded by a reset does not release the gate while the reset fetch runs', async () => {
    const g = new RefetchGate({ windowMs: 0, hidden: () => false });
    let releaseOld: () => void = () => undefined;
    g.request(() => new Promise<void>((r) => (releaseOld = r)));
    g.reset(() => new Promise<void>(() => undefined)); // the reset fetch stays in flight
    releaseOld();
    await flush(0);
    const next = vi.fn(async () => undefined);
    g.request(next);
    await flush(100);
    expect(next).not.toHaveBeenCalled();
  });
});
