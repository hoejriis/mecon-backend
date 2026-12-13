import { useEffect } from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { ApiClient } from '../api/client';
import type { SendRequest, Target } from '../api/types';
import { AuthContext, type AuthValue } from '../auth/AuthContext';
import { AttemptLedger } from '../discovery/attempts';
import { CursorStore } from '../discovery/cursors';
import { DiscoveryContext, type DiscoveryValue } from '../discovery/DiscoveryContext';
import { MemoryKv } from '../discovery/testkit.test-util';
import { sessionWith } from '../test/backend';
import { attempt, dmConversation } from '../test/m2';
import { DEFAULT_RETRY_DELAYS_MS } from './sendFlow';
import { MessagingProvider, useMessaging, type MessagingValue } from './MessagingContext';

const TARGET: Target = dmConversation.target;
const IDENT = 'ident_demo_0001';

const latest: { current: MessagingValue | null } = { current: null };
const live = new Proxy({} as MessagingValue, { get: (_t, k) => (latest.current as unknown as Record<string | symbol, unknown>)[k] });
function Probe() {
  const m = useMessaging();
  useEffect(() => {
    latest.current = m;
  });
  return null;
}

const createSendAttempt = vi.fn(async (req: SendRequest) => ({ attempt: attempt('queued', { client_attempt_id: req.client_attempt_id }), created: true }));
const openEvents = vi.fn((...args: [{ lastEventId?: string | null; signal?: AbortSignal }]) => (void args, new Promise<Response>(() => undefined)));
const api = { createSendAttempt, openEvents } as unknown as ApiClient;

async function setup(over: { status?: DiscoveryValue['status']; current?: () => string | null } = {}) {
  const kv = new MemoryKv();
  const ledger = new AttemptLedger(kv);
  const cursors = new CursorStore(kv);
  cursors.forInstance('C1').save('cursor-of-C1');
  cursors.forInstance('L1').save('cursor-of-L1');
  const draftSources: Array<() => unknown> = [];
  const value: DiscoveryValue = {
    status: over.status ?? 'active',
    cursor: cursors.forInstance('C1'),
    binding: { instanceId: 'C1', current: over.current ?? (() => 'C1') },
    ledger,
    registerDraftSource: (fn) => {
      draftSources.push(fn);
      return () => undefined;
    },
    runtime: null,
    enrol: async () => ({ result: { ok: false, reason: 'malformed' }, primed: [] }),
  };
  const auth = { status: 'signedIn', session: sessionWith({ messaging: 'available', send: 'available', events: 'available' }), api, refreshSession: async () => undefined } as unknown as AuthValue;
  const tree = (v: DiscoveryValue) => (
    <MemoryRouter>
      <AuthContext.Provider value={auth}>
        <DiscoveryContext.Provider value={v}>
          <MessagingProvider pollMs={0} retryDelaysMs={[]}>
            <Probe />
          </MessagingProvider>
        </DiscoveryContext.Provider>
      </AuthContext.Provider>
    </MemoryRouter>
  );
  return { value, ledger, draftSources, tree, kv };
}

beforeEach(() => {
  createSendAttempt.mockClear();
  openEvents.mockClear();
  latest.current = null;
});
afterEach(cleanup);

describe('MessagingContext with endpoint discovery', () => {
  it('sends at the contract\'s 2 s and 4 s', () => {
    expect([...DEFAULT_RETRY_DELAYS_MS]).toEqual([2000, 4000]);
  });

  it('resumes the event stream from the cursor of this instance, and never from another instance\'s', async () => {
    const s = await setup();
    render(s.tree(s.value));
    await waitFor(() => expect(openEvents).toHaveBeenCalledTimes(1));
    expect(openEvents.mock.calls[0]![0].lastEventId).toBe('cursor-of-C1');
  });

  it('waits for the cursors to be read before it opens the stream', async () => {
    const s = await setup({ status: 'loading' });
    const view = render(s.tree(s.value));
    await act(async () => new Promise((r) => setTimeout(r, 30)));
    expect(openEvents).not.toHaveBeenCalled();
    view.rerender(s.tree({ ...s.value, status: 'active' }));
    await waitFor(() => expect(openEvents).toHaveBeenCalledTimes(1));
  });

  it('binds a send to this instance in the ledger and settles it', async () => {
    const s = await setup();
    render(s.tree(s.value));
    await waitFor(() => expect(latest.current).not.toBeNull());
    act(() => live.setDraftText(TARGET, 'hello'));
    let id = '';
    act(() => {
      live.send(TARGET, IDENT, { path: 'backend' });
    });
    await waitFor(() => expect(createSendAttempt).toHaveBeenCalledTimes(1));
    id = createSendAttempt.mock.calls[0]![0].client_attempt_id;
    await waitFor(() => expect(s.ledger.get(id)?.phase).toBe('accepted'));
    expect(s.ledger.get(id)).toMatchObject({ instanceId: 'C1' });
  });

  it('posts nothing while the endpoint in use is another instance: the attempt stays ambiguous and bound', async () => {
    const s = await setup({ current: () => 'L1' });
    render(s.tree(s.value));
    await waitFor(() => expect(latest.current).not.toBeNull());
    act(() => live.setDraftText(TARGET, 'hello'));
    act(() => {
      live.send(TARGET, IDENT, { path: 'backend' });
    });
    await waitFor(() => expect(live.attemptsFor(TARGET)[0]?.phase).toBe('ambiguous'));
    await act(async () => new Promise((r) => setTimeout(r, 30)));
    expect(createSendAttempt).not.toHaveBeenCalled();
    expect(s.ledger.all()[0]).toMatchObject({ instanceId: 'C1', phase: 'ambiguous' });
  });

  it('does not repost an attempt that arrived bound to another instance', async () => {
    const s = await setup();
    await s.ledger.adopt('imported', 'L1', 'ambiguous');
    expect(s.ledger.mayPostTo('imported', 'C1')).toBe(false);
    const bound = await s.ledger.bind('imported', 'd', 'C1');
    expect(bound).toEqual({ ok: false, boundTo: 'L1' });
  });

  it('offers the drafts (id and text) to a handoff, read at the moment it is made', async () => {
    const s = await setup();
    render(s.tree(s.value));
    await waitFor(() => expect(s.draftSources.length).toBeGreaterThan(0));
    act(() => live.setDraftText(TARGET, 'unsent words'));
    const drafts = s.draftSources.at(-1)!() as Array<{ id: string; text: string }>;
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toEqual({ id: live.draftIdFor(TARGET), text: 'unsent words' });
    expect(Object.keys(drafts[0]!).sort()).toEqual(['id', 'text']);
  });
});
