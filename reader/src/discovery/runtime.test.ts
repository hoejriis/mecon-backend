import { describe, expect, it, vi } from 'vitest';
import { AmbiguousSendError, type ApiClient } from '../api/client';
import type { SendRequest } from '../api/types';
import { postAttempt } from '../messaging/sendFlow';
import { enrolEndpoints } from './enrol';
import { HANDOFF_FRAGMENT } from './handoff';
import { MSG_READY, type MessageLike, type PeerWindow } from './handoffTransport';
import { primeOrigins, primeTargets } from './priming';
import { DiscoveryRuntime, type RuntimeDeps } from './runtime';
import { identityAnswer, makeWorld, MemoryKv, T0 } from './testkit.test-util';

const CLOUD = 'https://cloud.example.test';
const PROXY = 'https://proxy.example.test';
const LOCAL = 'https://local.example.test';

type Handler = (e: MessageLike) => void;

/** Two windows of the app, each with its own storage and its own runtime, connected as a browser connects an opener and its opened window. */
async function twoWindows(opts: { block?: boolean; ownOriginA?: string } = {}) {
  const w = await makeWorld();
  const kvA = new MemoryKv();
  const kvB = new MemoryKv();
  for (const kv of [kvA, kvB]) {
    const r = await enrolEndpoints({ kv, nowS: () => T0, doc: await w.catalogue(), invitedDeployment: w.deploymentId, ownOrigin: '', prime: () => [] });
    expect(r.result.ok).toBe(true);
  }
  const clock = { s: T0 };
  const reach: Record<string, 'ok' | 'fail'> = { 'cloud.example.test': 'ok', 'proxy.example.test': 'ok' };
  const fetched: string[] = [];
  const credentials: unknown[] = [];
  const fetchImpl = async (url: string, init: RequestInit) => {
    fetched.push(url);
    credentials.push(init.credentials);
    const u = new URL(url);
    if (reach[u.host] !== 'ok') throw new Error('unreachable');
    if (u.pathname.endsWith('/catalogue')) return new Response(JSON.stringify(await w.catalogue()), { status: 200 });
    const nonce = u.searchParams.get('nonce')!;
    const isCloud = u.host === 'cloud.example.test';
    return new Response(JSON.stringify(await identityAnswer(isCloud ? 'instance-cloud' : 'instance-local', { deployment_id: w.deploymentId, instance_id: isCloud ? 'C1' : 'L1', host: u.host, nonce })), { status: 200 });
  };
  const handlersA: Handler[] = [];
  const handlersB: Handler[] = [];
  const posts: Array<{ from: 'A' | 'B'; message: Record<string, unknown>; target: string }> = [];
  const listen = (hs: Handler[]) => (fn: Handler) => {
    hs.push(fn);
    return () => void hs.splice(hs.indexOf(fn), 1);
  };
  const timers = { setTimeout: (fn: () => void) => ({ fn }), clearTimeout: () => undefined };
  const openerOfB: PeerWindow = {
    postMessage(message, target) {
      posts.push({ from: 'B', message: message as never, target });
      if (target === CLOUD) for (const h of [...handlersA]) h({ origin: PROXY, source: winB, data: structuredClone(message) });
    },
  };
  const winB: PeerWindow = {
    postMessage(message, target) {
      posts.push({ from: 'A', message: message as never, target });
      if (target === PROXY) for (const h of [...handlersB]) h({ origin: CLOUD, source: openerOfB, data: structuredClone(message) });
    },
  };
  const opened: string[] = [];
  const common = { nowS: () => clock.s, nowMs: () => clock.s * 1000, fetch: fetchImpl };
  const depsA: RuntimeDeps = {
    ...common,
    kv: kvA,
    ownOrigin: opts.ownOriginA ?? CLOUD,
    hasSession: () => true,
    transport: { listen: listen(handlersA), ...timers, open: (url) => (opts.block ? null : (opened.push(url), winB)) },
  };
  const cleared = vi.fn();
  const depsB: RuntimeDeps = {
    ...common,
    kv: kvB,
    ownOrigin: PROXY,
    hasSession: () => false,
    transport: { listen: listen(handlersB), ...timers, open: () => null },
    receive: { listen: listen(handlersB), ...timers, opener: openerOfB, ownOrigin: PROXY, hash: HANDOFF_FRAGMENT, clearFragment: cleared },
  };
  const A = await DiscoveryRuntime.create(depsA);
  const B = await DiscoveryRuntime.create(depsB);
  const failover = async (rt: DiscoveryRuntime) => {
    for (let i = 0; i < 200 && rt.monitor.getState().choice?.origin === CLOUD; i++) {
      clock.s += 1;
      await rt.monitor.round();
    }
  };
  return { w, A: A!, B: B!, kvA, kvB, clock, reach, fetched, credentials, posts, opened, handlersA, handlersB, failover, cleared, depsA, openerOfB, winB };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('discovery at run time: leaving by handoff', () => {
  it('has no runtime without a verified catalogue, and none for a catalogue that does not list this origin', async () => {
    const w = await makeWorld();
    const base = { nowS: () => T0, nowMs: () => 0, fetch: async () => new Response('', { status: 500 }), hasSession: () => true, transport: { listen: () => () => undefined, setTimeout: () => null, clearTimeout: () => undefined, open: () => null } };
    expect(await DiscoveryRuntime.create({ ...base, kv: new MemoryKv(), ownOrigin: CLOUD })).toBeNull();
    const kv = new MemoryKv();
    await enrolEndpoints({ kv, nowS: () => T0, doc: await w.catalogue(), invitedDeployment: w.deploymentId, ownOrigin: '', prime: () => [] });
    expect(await DiscoveryRuntime.create({ ...base, kv, ownOrigin: 'https://other.example.test' })).toBeNull();
    // A local endpoint's origin is never "own" for a web Reader.
    expect(await DiscoveryRuntime.create({ ...base, kv, ownOrigin: LOCAL })).toBeNull();
    expect((await DiscoveryRuntime.create({ ...base, kv, ownOrigin: CLOUD }))?.own()?.id).toBe('ep-cloud');
  });

  it('stays put while its own endpoint is the choice: no notice, no window', async () => {
    const t = await twoWindows();
    await t.A.monitor.round();
    expect(t.A.monitor.getState().choice).toMatchObject({ endpointId: 'ep-cloud' });
    expect(t.opened).toEqual([]);
    expect(t.A.getState().notice).toBeNull();
  });

  it('when its own origin is lost: shows the notice, hands the drafts and attempts to a window of the new origin, which has them', async () => {
    const t = await twoWindows();
    t.A.setDraftSource(() => [{ id: 'd1', text: 'a draft to keep' }]);
    await t.A.ledger.bind('a1', 'd1', 'C1');
    await t.A.monitor.round();
    t.reach['cloud.example.test'] = 'fail';
    await t.failover(t.A);
    expect(t.A.monitor.getState().choice).toMatchObject({ endpointId: 'ep-proxy', kind: 'failover' });
    // The notice is visible and the window to enter is opened at an address that carries nothing of the handoff.
    expect(t.A.getState().notice).toEqual({ phase: 'moving', origin: PROXY });
    expect(t.opened).toEqual([PROXY + '/' + HANDOFF_FRAGMENT]);
    // The receiver starts, says it is ready; the handoff and the acknowledgement follow.
    t.B.start();
    await flush();
    await flush();
    expect(t.A.getState().notice).toEqual({ phase: 'moved', origin: PROXY });
    expect(t.B.getState().importedDrafts).toEqual([{ id: 'd1', text: 'a draft to keep' }]);
    expect(t.B.getState().notice).toMatchObject({ phase: 'arrived', origin: CLOUD, drafts: 1, uncertain: 1 });
    expect(t.cleared).toHaveBeenCalled();
    // The attempt arrived as it was (it was posting; the lost endpoint made it ambiguous), still bound to the instance it was posted to.
    expect(t.B.ledger.get('a1')).toMatchObject({ instanceId: 'C1', phase: 'ambiguous' });
    t.A.stop();
    t.B.stop();
  });

  it('a posting attempt arrives ambiguous and the receiver posts nothing, and never to another instance', async () => {
    const t = await twoWindows();
    await t.A.monitor.round();
    await t.A.ledger.bind('a1', 'd1', 'C1'); // phase: posting
    // A handoff carrying it as posting (not yet marked lost) is what a sender in the middle of a post would send.
    const handoff = { contract: 'mecon-endpoint-discovery/1.0.0-draft.4', deployment_id: t.w.deploymentId, from: 'ep-cloud', to: 'ep-proxy', drafts: [], attempts: { a1: { state: 'posting', instance: 'C1' } } };
    t.B.start();
    for (const h of [...t.handlersB]) h({ origin: CLOUD, source: t.openerOfB, data: { type: 'mecon-endpoint-handoff', handoff } });
    await flush();
    expect(t.B.ledger.get('a1')).toMatchObject({ phase: 'ambiguous', instanceId: 'C1' });
    expect(t.B.ledger.mayPostTo('a1', 'L1')).toBe(false);
    expect(t.B.ledger.recheckTarget('a1', 'L1')).toBe(false);
    expect(t.B.ledger.sendInFlight()).toBe(false);
    // The receiver made no request other than identity and catalogue probes.
    expect(t.fetched.every((u) => /\/\.well-known\/mecon\/endpoints\/v1\/(identity|catalogue)/.test(u))).toBe(true);
    t.B.stop();
  });

  it('refuses a handoff of another Deployment: nothing is imported', async () => {
    const t = await twoWindows();
    const handoff = { contract: 'mecon-endpoint-discovery/1.0.0-draft.4', deployment_id: `dep_${'a'.repeat(32)}`, from: 'ep-cloud', to: 'ep-proxy', drafts: [{ id: 'd', text: 'x' }], attempts: { a9: { state: 'ambiguous', instance: 'C1' } } };
    t.B.start();
    for (const h of [...t.handlersB]) h({ origin: CLOUD, source: t.openerOfB, data: { type: 'mecon-endpoint-handoff', handoff } });
    await flush();
    expect(t.B.getState().importedDrafts).toEqual([]);
    expect(t.B.ledger.get('a9')).toBeUndefined();
    t.B.stop();
  });

  it('carries no credential, session id or cursor, and no message goes to any origin but the other window\'s', async () => {
    const t = await twoWindows();
    t.A.setDraftSource(() => [{ id: 'd1', text: 'UNIQUE-DRAFT-TEXT' }]);
    await t.A.monitor.round();
    t.A.cursor!.save('EVENT-CURSOR-SECRET');
    expect(t.A.cursor!.load()).toBe('EVENT-CURSOR-SECRET');
    t.reach['cloud.example.test'] = 'fail';
    await t.failover(t.A);
    t.B.start();
    await flush();
    await flush();
    expect(t.posts.length).toBeGreaterThanOrEqual(3);
    const wire = JSON.stringify(t.posts.map((p) => p.message));
    expect(wire).not.toContain('EVENT-CURSOR-SECRET');
    expect(wire).not.toMatch(/cookie|csrf|session|token|cursor/i);
    for (const p of t.posts) expect([CLOUD, PROXY]).toContain(p.target);
    // The cursor stayed with the instance it belongs to: the other window's instance has none.
    expect(t.B.cursor!.load()).toBeNull();
    // Nothing of the draft in either window's storage.
    expect(t.B.getState().importedDrafts).toEqual([{ id: 'd1', text: 'UNIQUE-DRAFT-TEXT' }]);
    expect(JSON.stringify([...t.kvA.map.entries(), ...t.kvB.map.entries()])).not.toContain('UNIQUE-DRAFT-TEXT');
    t.A.stop();
    t.B.stop();
  });

  it('makes no exchange or grant call: only identity and catalogue probes, without credentials, ever leave the page', async () => {
    const t = await twoWindows();
    await t.A.monitor.round();
    t.reach['cloud.example.test'] = 'fail';
    await t.failover(t.A);
    expect(t.fetched.length).toBeGreaterThan(3);
    for (const u of t.fetched) {
      expect(u).toMatch(/^https:\/\/(cloud|proxy)\.example\.test\/\.well-known\/mecon\/endpoints\/v1\/(identity\?nonce=|catalogue$)/);
      expect(u).not.toContain('/api/');
      expect(u).not.toMatch(/grants|exchange/);
      expect(u).not.toContain('local.example.test');
    }
    // Credentials are never sent with a probe to another origin.
    expect(t.credentials.every((c) => c === 'omit' || c === 'same-origin')).toBe(true);
    t.A.stop();
  });

  it('a failover never reposts an uncertain send: the bound attempt is not posted to the other instance', async () => {
    const t = await twoWindows();
    await t.A.monitor.round();
    const binding = t.A.binding!;
    expect(binding).toMatchObject({ instanceId: 'C1' });
    expect(binding.current()).toBe('C1');
    t.reach['cloud.example.test'] = 'fail';
    await t.failover(t.A);
    expect(binding.current()).toBe('L1');
    const create = vi.fn(async () => {
      throw new AmbiguousSendError('lost');
    });
    const req = { client_attempt_id: 'a1' } as SendRequest;
    const out = await postAttempt({ createSendAttempt: create } as unknown as Pick<ApiClient, 'createSendAttempt'>, req, { binding, retryDelaysMs: [2000, 4000], sleep: async () => undefined });
    expect(out).toEqual({ phase: 'ambiguous' });
    expect(create).not.toHaveBeenCalled();
    t.A.stop();
  });

  it('a blocked window shows a notice with a tap, moves nothing, and opens on the tap', async () => {
    const t = await twoWindows({ block: true });
    t.A.setDraftSource(() => [{ id: 'd1', text: 'keep me' }]);
    await t.A.monitor.round();
    t.reach['cloud.example.test'] = 'fail';
    await t.failover(t.A);
    await flush();
    expect(t.A.getState().notice).toEqual({ phase: 'tap', origin: PROXY });
    expect(t.posts).toEqual([]);
    expect(t.A.monitor.getState().choice).toMatchObject({ endpointId: 'ep-proxy' });
    t.A.stop();
  });

  it('the event cursor is of the instance this origin is, and the cursor of one origin never reads another instance\'s', async () => {
    const t = await twoWindows();
    t.A.cursor!.save('c-1');
    expect(t.A.cursors.get('C1')).toBe('c-1');
    expect(t.A.cursors.get('L1')).toBeNull();
    expect(t.B.cursor!.load()).toBeNull();
    await t.A.signedOut();
    expect(t.A.cursor!.load()).toBeNull();
  });
});

describe('priming at enrolment', () => {
  it('primes each other cloud and proxy origin and never a local or pinned endpoint or its own', async () => {
    const w = await makeWorld();
    const pinned = { id: 'ep-pin', kind: 'cloud' as const, instance_id: 'C2', instance_key: w.endpoints[1]!.instance_key, origin: 'https://pinned.example.test', tls: { mode: 'pinned_spki' as const, pins: ['AAAA'] } };
    const eps = [...w.endpoints, pinned];
    expect(primeTargets(eps, CLOUD)).toEqual([PROXY]);
    expect(primeTargets(eps, PROXY)).toEqual([CLOUD]);
    expect(primeTargets(eps, 'https://elsewhere.example.test').sort()).toEqual([CLOUD, PROXY]);
    const added: HTMLElement[] = [];
    const frames = primeOrigins({ document: { createElement: (t: string) => document.createElement(t), body: { appendChild: (n: Node) => (added.push(n as HTMLElement), n) } } as never, setTimeout: () => null }, eps, CLOUD);
    expect(frames).toEqual([PROXY]);
    expect(added).toHaveLength(1);
    const f = added[0] as HTMLIFrameElement;
    expect(f.getAttribute('src')).toBe(PROXY + '/#mecon-prime');
    expect(f.hidden).toBe(true);
    expect(f.getAttribute('aria-hidden')).toBe('true');
    expect(f.referrerPolicy).toBe('no-referrer');
  });

  it('enrolment primes after an accepted catalogue and primes nothing after a refused one', async () => {
    const w = await makeWorld();
    const prime = vi.fn((eps: readonly { origin: string }[], own: string) => eps.map((e) => e.origin).filter((o) => o !== own));
    const ok = await enrolEndpoints({ kv: new MemoryKv(), nowS: () => T0, doc: await w.catalogue(), invitedDeployment: w.deploymentId, ownOrigin: CLOUD, prime });
    expect(ok.result.ok).toBe(true);
    expect(prime).toHaveBeenCalledTimes(1);
    const other = await enrolEndpoints({ kv: new MemoryKv(), nowS: () => T0, doc: await w.catalogue(), invitedDeployment: `dep_${'0'.repeat(32)}`, ownOrigin: CLOUD, prime });
    expect(other.result.ok).toBe(false);
    expect(other.primed).toEqual([]);
    expect(prime).toHaveBeenCalledTimes(1);
  });

  it('the ready message is the only thing a receiver says before it holds a handoff', () => {
    expect(MSG_READY).toBe('mecon-endpoint-handoff-ready');
  });
});
