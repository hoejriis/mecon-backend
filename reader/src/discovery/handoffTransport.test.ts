import { describe, expect, it, vi } from 'vitest';
import { buildHandoff, HANDOFF_FRAGMENT, type Handoff, type ReceiveContext } from './handoff';
import { isHandoffWindow, MSG_ACK, MSG_HANDOFF, MSG_READY, receiveHandoff, sendHandoff, type MessageLike, type PeerWindow } from './handoffTransport';
import { makeWorld } from './testkit.test-util';

const CLOUD = 'https://cloud.example.test';
const PROXY = 'https://proxy.example.test';

type Handler = (e: MessageLike) => void;

/** Two windows of the app, as the browser connects them: A (the cloud origin) opens B (the proxy origin). */
async function pair(opts: { block?: boolean; receiverContext?: ReceiveContext | null; onHandoff?: (h: Handoff) => void } = {}) {
  const w = await makeWorld();
  const ctxB: ReceiveContext = { deploymentId: w.deploymentId, ownEndpointId: 'ep-proxy', endpoints: w.endpoints };
  const handlersA: Handler[] = [];
  const handlersB: Handler[] = [];
  const posts: Array<{ from: 'A' | 'B'; message: { type?: string } & Record<string, unknown>; target: string }> = [];
  const timers: Array<{ fn: () => void; ms: number; live: boolean }> = [];
  const env = (hs: Handler[]) => ({
    listen: (fn: Handler) => {
      hs.push(fn);
      return () => void hs.splice(hs.indexOf(fn), 1);
    },
    setTimeout: (fn: () => void, ms: number) => {
      const t = { fn, ms, live: true };
      timers.push(t);
      return t;
    },
    clearTimeout: (t: unknown) => void ((t as { live: boolean } | null) && ((t as { live: boolean }).live = false)),
  });
  // What B holds of A (its opener) and what A holds of B (the window it opened).
  const openerOfB: PeerWindow = {
    postMessage(message, target) {
      posts.push({ from: 'B', message: message as never, target });
      if (target === CLOUD) for (const h of [...handlersA]) h({ origin: PROXY, source: winB, data: structuredClone(message) });
    },
  };
  const winB: PeerWindow & { closed?: boolean } = {
    postMessage(message, target) {
      posts.push({ from: 'A', message: message as never, target });
      if (target === PROXY) for (const h of [...handlersB]) h({ origin: CLOUD, source: openerOfB, data: structuredClone(message) });
    },
  };
  const opened: string[] = [];
  const envA = { ...env(handlersA), open: (url: string) => (opts.block ? null : (opened.push(url), winB)) };
  const received: Handoff[] = [];
  const refused: string[] = [];
  const ctx = opts.receiverContext === undefined ? ctxB : opts.receiverContext;
  const startReceiver = () =>
    receiveHandoff({ ...env(handlersB), opener: openerOfB, ownOrigin: PROXY }, () => ctx, (h) => (opts.onHandoff ?? ((x) => received.push(x)))(h), (r) => refused.push(r));
  const handoff = buildHandoff({
    deploymentId: w.deploymentId,
    from: 'ep-cloud',
    to: 'ep-proxy',
    drafts: [{ id: 'd1', text: 'the draft text' }],
    ledger: [{ attemptId: 'a1', draftId: 'd1', instanceId: 'C1', phase: 'posting', replaces: null }],
  });
  return { w, envA, startReceiver, handoff, posts, opened, received, refused, handlersA, handlersB, winB, openerOfB, timers };
}

/** The sender opens the window; the window loads and starts its receiver; the exchange runs. */
async function run(p: Awaited<ReturnType<typeof pair>>, handoff: Handoff = p.handoff) {
  const done = sendHandoff(p.envA, { target: { origin: PROXY }, handoff });
  const stop = p.startReceiver();
  const result = await done;
  stop();
  return result;
}

describe('the transport of a handoff', () => {
  it('opens the window with an address that carries only a fragment naming the purpose, then hands over and is acknowledged', async () => {
    const p = await pair();
    const result = await run(p);
    expect(result).toBe('delivered');
    expect(p.opened).toEqual([PROXY + '/' + HANDOFF_FRAGMENT]);
    expect(p.received).toHaveLength(1);
    expect(p.received[0]!.drafts).toEqual([{ id: 'd1', text: 'the draft text' }]);
    // A posting attempt arrives ambiguous.
    expect(p.received[0]!.attempts['a1']).toEqual({ state: 'ambiguous', instance: 'C1' });
  });

  it('no address carries anything of the handoff: no draft text, no id, no instance', async () => {
    const p = await pair();
    await run(p);
    for (const url of p.opened) {
      for (const secret of ['the draft text', 'd1', 'a1', 'C1', p.w.deploymentId]) expect(url).not.toContain(secret);
      expect(new URL(url).search).toBe('');
      expect(new URL(url).pathname).toBe('/');
    }
  });

  it('every message is posted with the other window\'s exact origin as its target, never "*"', async () => {
    const p = await pair();
    await run(p);
    expect(p.posts.length).toBeGreaterThanOrEqual(3);
    for (const post of p.posts) {
      expect(post.target).not.toBe('*');
      expect(post.target).toMatch(/^https:\/\/[a-z.]+$/);
    }
    // The ready message goes only to the other cloud or proxy origins of the receiver's catalogue, never its own or the local one.
    const ready = p.posts.filter((x) => x.message.type === MSG_READY);
    expect(ready.map((x) => x.target).sort()).toEqual([CLOUD]);
    // The handoff itself goes to the receiver's origin alone.
    const hand = p.posts.filter((x) => x.message.type === MSG_HANDOFF);
    expect(hand.map((x) => [x.from, x.target])).toEqual([['A', PROXY]]);
    // And the acknowledgement goes back to the sender's origin alone.
    const ack = p.posts.filter((x) => x.message.type === MSG_ACK);
    expect(ack.map((x) => [x.from, x.target])).toEqual([['B', CLOUD]]);
  });

  it('the sender hands nothing over to a window or an origin it did not open', async () => {
    const p = await pair();
    const hands = vi.spyOn(p.winB, 'postMessage');
    const done = sendHandoff(p.envA, { target: { origin: PROXY }, handoff: p.handoff, timeoutMs: 50 });
    // A page of another origin, and the right origin from another window, both say "ready".
    const stranger: PeerWindow = { postMessage: vi.fn() };
    for (const h of [...p.handlersA]) {
      h({ origin: 'https://evil.example.test', source: p.winB, data: { type: MSG_READY } });
      h({ origin: PROXY, source: stranger, data: { type: MSG_READY } });
      h({ origin: CLOUD, source: p.winB, data: { type: MSG_READY } });
    }
    expect(hands).not.toHaveBeenCalled();
    p.timers.find((t) => t.ms === 50)!.fn();
    expect(await done).toBe('timeout');
  });

  it('the sender takes an acknowledgement only from the window and origin it opened', async () => {
    const p = await pair();
    const done = sendHandoff(p.envA, { target: { origin: PROXY }, handoff: p.handoff, timeoutMs: 50 });
    for (const h of [...p.handlersA]) {
      h({ origin: 'https://evil.example.test', source: p.winB, data: { type: MSG_ACK, ok: true } });
      h({ origin: PROXY, source: { postMessage: vi.fn() }, data: { type: MSG_ACK, ok: true } });
    }
    p.timers.find((t) => t.ms === 50)!.fn();
    expect(await done).toBe('timeout');
  });

  it('the receiver ignores a handoff from a page that is not a web origin of its catalogue, and does not answer it', async () => {
    const p = await pair();
    p.startReceiver();
    for (const origin of ['https://evil.example.test', 'https://local.example.test', PROXY]) {
      for (const h of [...p.handlersB]) h({ origin, source: p.openerOfB, data: { type: MSG_HANDOFF, handoff: p.handoff } });
    }
    expect(p.received).toHaveLength(0);
    expect(p.refused).toHaveLength(0);
    expect(p.posts.filter((x) => x.message.type === MSG_ACK)).toHaveLength(0);
  });

  it('the receiver ignores a message from a window other than the one that opened it, even from a listed origin', async () => {
    const p = await pair();
    p.startReceiver();
    const other: PeerWindow = { postMessage: vi.fn() };
    for (const h of [...p.handlersB]) h({ origin: CLOUD, source: other, data: { type: MSG_HANDOFF, handoff: p.handoff } });
    expect(p.received).toHaveLength(0);
    expect(other.postMessage).not.toHaveBeenCalled();
  });

  it('the receiver refuses another Deployment and tells the listed origin so', async () => {
    const p = await pair();
    p.startReceiver();
    const wrong = { ...p.handoff, deployment_id: `dep_${'1'.repeat(32)}` };
    for (const h of [...p.handlersB]) h({ origin: CLOUD, source: p.openerOfB, data: { type: MSG_HANDOFF, handoff: wrong } });
    expect(p.received).toHaveLength(0);
    expect(p.refused).toEqual(['deployment_mismatch']);
    const ack = p.posts.filter((x) => x.message.type === MSG_ACK);
    expect(ack.map((x) => [x.target, x.message['ok']])).toEqual([[CLOUD, false]]);
  });

  it('accepts one handoff only', async () => {
    const p = await pair();
    p.startReceiver();
    for (let i = 0; i < 3; i++) for (const h of [...p.handlersB]) h({ origin: CLOUD, source: p.openerOfB, data: { type: MSG_HANDOFF, handoff: p.handoff } });
    expect(p.received).toHaveLength(1);
  });

  it('does nothing before the receiver holds a verified catalogue', async () => {
    const p = await pair({ receiverContext: null });
    p.startReceiver();
    for (const h of [...p.handlersB]) h({ origin: CLOUD, source: p.openerOfB, data: { type: MSG_HANDOFF, handoff: p.handoff } });
    expect(p.received).toHaveLength(0);
    expect(p.posts).toHaveLength(0);
  });

  it('reports blocked when the browser does not open the window without a tap, and sends nothing', async () => {
    const p = await pair({ block: true });
    expect(await sendHandoff(p.envA, { target: { origin: PROXY }, handoff: p.handoff })).toBe('blocked');
    expect(p.posts).toHaveLength(0);
  });

  it('reports a refusal and a silence as such', async () => {
    const p = await pair();
    const bad = { ...p.handoff, deployment_id: `dep_${'2'.repeat(32)}` };
    expect(await run(p, bad)).toBe('refused');
    const q = await pair();
    const silent = sendHandoff(q.envA, { target: { origin: PROXY }, handoff: q.handoff, timeoutMs: 10 });
    q.timers.find((t) => t.ms === 10)!.fn();
    expect(await silent).toBe('timeout');
  });

  it('puts nothing in web storage or a database: only messages carry it', async () => {
    const set = vi.spyOn(Storage.prototype, 'setItem');
    const p = await pair();
    await run(p);
    expect(set).not.toHaveBeenCalled();
    expect(JSON.stringify([localStorage, sessionStorage])).not.toContain('the draft text');
    set.mockRestore();
  });

  it('a window is a handoff window only with the fragment and an opener', () => {
    expect(isHandoffWindow(HANDOFF_FRAGMENT, {})).toBe(true);
    expect(isHandoffWindow(HANDOFF_FRAGMENT, null)).toBe(false);
    expect(isHandoffWindow('', {})).toBe(false);
    expect(isHandoffWindow('#other', {})).toBe(false);
  });
});
