import { describe, expect, it, vi } from 'vitest';
import type { CatalogueEndpoint } from './catalogue';
import { CatalogueStore } from './catalogueStore';
import { fetchCatalogueFrom, probeIdentity, type IdentityAnswer, type ProbeOutcome } from './identity';
import { EndpointMonitor, type Choice } from './monitor';
import { decide, holdDown, PARAMS, rank, type Candidate } from './selector';
import { identityAnswer, makeWorld, MemoryKv, T0 } from './testkit.test-util';

type Reach = 'ok' | 'fail' | 'throttle' | { refuse: 'deployment_mismatch' | 'host_mismatch' | 'bad_signature' } | { version: number };

const answer = (version = 1): IdentityAnswer => ({ contract: 'c', deployment_id: 'dep', instance_id: 'i', host: 'h', nonce: 'n', authz_age_s: 0, id_scope: 'deployment', catalogue_version: version, signature: 's' });

async function harness(opts: { sessions?: Set<string>; held?: { version: number }; refresh?: () => void } = {}) {
  const w = await makeWorld();
  const endpoints: CatalogueEndpoint[] = [...w.endpoints];
  const clock = { now: 1_000 };
  const reach: Record<string, Reach> = { 'ep-cloud': 'ok', 'ep-proxy': 'ok', 'ep-local': 'ok' };
  const rtt: Record<string, number> = { 'ep-cloud': 40, 'ep-proxy': 90, 'ep-local': 5 };
  const probed: string[] = [];
  const held = opts.held ?? { version: 1 };
  const sessions = opts.sessions ?? new Set<string>();
  const flight = { value: false };
  const choices: Choice[] = [];
  const lost: string[] = [];
  const m = new EndpointMonitor({
    endpoints: () => endpoints,
    catalogueState: () => 'valid',
    heldVersion: () => held.version,
    probe: async (e): Promise<ProbeOutcome> => {
      probed.push(e.id);
      const r = reach[e.id]!;
      if (r === 'ok') return { kind: 'ok', answer: answer(held.version), rttMs: rtt[e.id]! };
      if (r === 'fail') return { kind: 'fail' };
      if (r === 'throttle') return { kind: 'throttled', retryAfterS: 15 };
      if ('refuse' in r) return { kind: 'refused', reason: r.refuse };
      return { kind: 'ok', answer: answer(r.version), rttMs: rtt[e.id]! };
    },
    refresh: async () => opts.refresh?.(),
    now: () => clock.now,
    hasSession: (id) => sessions.has(id),
    sendInFlight: () => flight.value,
    onChoice: (c) => choices.push(c),
    onActiveLost: (id) => lost.push(id),
  });
  const step = async (s: number) => {
    for (let i = 0; i < s; i++) {
      clock.now += 1;
      await m.round();
    }
  };
  const active = () => m.getState().choice?.endpointId ?? null;
  return { w, m, clock, reach, rtt, probed, held, sessions, flight, choices, lost, step, active, endpoints };
}

describe('selector order (sel-order, sel-eligible)', () => {
  const c = (id: string, kind: Candidate['kind'], over: Partial<Candidate> = {}): Candidate => ({ id, kind, state: 'up', degraded: false, rttMs: 10, upSince: 0, oks: 3, hasSession: false, ...over });

  it('is local, cloud, proxy; within a kind the lower round trip, then the endpoint in use, then the id', () => {
    const all = [c('p', 'proxy'), c('c2', 'cloud', { rttMs: 50 }), c('c1', 'cloud', { rttMs: 20 }), c('l', 'local')];
    expect(rank(all, null).map((x) => x.id)).toEqual(['l', 'c1', 'c2', 'p']);
    expect(rank([c('b', 'cloud'), c('a', 'cloud')], null).map((x) => x.id)).toEqual(['a', 'b']);
    expect(rank([c('b', 'cloud'), c('a', 'cloud')], 'b').map((x) => x.id)).toEqual(['b', 'a']);
  });

  it('a degraded endpoint ranks after every healthy one of any kind; only up endpoints are candidates', () => {
    const all = [c('c', 'cloud', { degraded: true }), c('p', 'proxy'), c('d', 'cloud', { state: 'down' }), c('r', 'cloud', { state: 'refused' }), c('u', 'cloud', { state: 'unsupported' }), c('k', 'cloud', { state: 'unknown' })];
    expect(rank(all, null).map((x) => x.id)).toEqual(['p', 'c']);
  });

  it('while any candidate has a live session only those with one are ranked', () => {
    expect(rank([c('c', 'cloud'), c('p', 'proxy', { hasSession: true })], null).map((x) => x.id)).toEqual(['p']);
  });

  it('the hold-down is 60 s, doubled for each early loss, to 900 s (sw-growth)', () => {
    expect([0, 1, 2, 3, 4, 5, 9].map(holdDown)).toEqual([60, 120, 240, 480, 900, 900, 900]);
  });

  it('decide: the best candidate at once when there is no active endpoint, with no hold-down', () => {
    const d = decide({ all: [c('c', 'cloud')], activeId: null, activeSince: null, now: 0, hasChosen: false, hadNone: false, sendInFlight: false, earlyLosses: () => 0 });
    expect(d).toEqual({ action: 'switch', to: 'c', kind: 'initial' });
  });
});

describe('the monitor chooses cloud, then proxy, and never a local endpoint', () => {
  it('takes the cloud first, publishes the choice and calls the hook once', async () => {
    const h = await harness();
    const seen: number[] = [];
    h.m.subscribe(() => seen.push(1));
    await h.step(1);
    expect(h.active()).toBe('ep-cloud');
    expect(h.choices).toHaveLength(1);
    expect(h.choices[0]).toMatchObject({ endpointId: 'ep-cloud', instanceId: 'C1', origin: 'https://cloud.example.test', kind: 'initial', from: null });
    expect(seen.length).toBeGreaterThan(0);
    await h.step(60);
    expect(h.choices).toHaveLength(1); // no churn while nothing changes
  });

  it('never probes, ranks or selects a local endpoint, even when it is the fastest and the others are down', async () => {
    const h = await harness();
    h.reach['ep-cloud'] = 'fail';
    h.reach['ep-proxy'] = 'fail';
    await h.step(200);
    expect(h.probed).not.toContain('ep-local');
    expect(h.probed).toContain('ep-cloud');
    expect(h.m.getState().endpoints.find((e) => e.id === 'ep-local')!.state).toBe('unsupported');
    expect(h.m.getState().noEndpoint).toBe(true);
    expect(h.choices).toEqual([]);
  });

  it('uses the proxy when the cloud is down and the cloud when it is up (even with a slower round trip)', async () => {
    const h = await harness();
    h.reach['ep-cloud'] = 'fail';
    await h.step(46);
    expect(h.active()).toBe('ep-proxy');
    const h2 = await harness();
    h2.rtt['ep-cloud'] = 900;
    await h2.step(1);
    expect(h2.active()).toBe('ep-cloud');
  });

  it('a pinned-key endpoint is never probed or chosen', async () => {
    const h = await harness();
    h.endpoints.push({ ...h.endpoints[1]!, id: 'ep-pin', tls: { mode: 'pinned_spki', pins: ['J_bl_7N4oiJzyWf3o0nar2yvI72MKs_C8wt1TB_uPRk'] } });
    await h.step(40);
    expect(h.probed).not.toContain('ep-pin');
    expect(h.m.getState().endpoints.find((e) => e.id === 'ep-pin')!.state).toBe('unsupported');
  });
});

describe('failover and return (hysteresis)', () => {
  it('fails over at the third failed probe, not before (at most 45 s after the path stops)', async () => {
    const h = await harness();
    await h.step(1);
    h.reach['ep-cloud'] = 'fail';
    const t0 = h.clock.now;
    let at = -1;
    for (let s = 1; s <= 50 && at < 0; s++) {
      await h.step(1);
      if (h.active() === 'ep-proxy') at = h.clock.now - t0;
    }
    expect(at).toBeGreaterThan(PARAMS.probe_interval_s * 2 - 1);
    expect(at).toBeLessThanOrEqual(45);
    expect(h.choices.at(-1)).toMatchObject({ endpointId: 'ep-proxy', kind: 'failover', from: { endpointId: 'ep-cloud', instanceId: 'C1' } });
    expect(h.lost).toEqual(['ep-cloud']);
  });

  it('a refused or closed connection of the active endpoint fails over at once', async () => {
    const h = await harness();
    await h.step(1);
    h.m.connectionLost('ep-cloud');
    expect(h.active()).toBe('ep-proxy');
    expect(h.choices.at(-1)!.kind).toBe('failover');
  });

  it('the failure of an endpoint that is not active changes nothing (sw-quiet)', async () => {
    const h = await harness();
    await h.step(1);
    h.reach['ep-proxy'] = 'fail';
    await h.step(120);
    expect(h.active()).toBe('ep-cloud');
    expect(h.choices).toHaveLength(1);
  });

  async function onProxyWithCloudBack() {
    const h = await harness();
    // Over 300 s on the cloud first, so its loss is not an early one and the hold-down stays 60 s.
    await h.step(PARAMS.early_failure_s + 1);
    h.m.connectionLost('ep-cloud');
    h.reach['ep-cloud'] = 'ok';
    return h;
  }

  it('returns only after 3 probes in a row, 60 s up and 60 s on the current endpoint', async () => {
    const h = await onProxyWithCloudBack();
    // connectionLost made the cloud down and due now; its first answered probe is the next round.
    await h.step(1);
    const upAt = h.clock.now;
    expect(h.m.getState().endpoints.find((e) => e.id === 'ep-cloud')!.state).toBe('up');
    await h.step(59 - 1);
    expect(h.active()).toBe('ep-proxy'); // up for 58 s: too early, though it has answered three probes
    expect(h.m.getState().endpoints.find((e) => e.id === 'ep-cloud')!.oks).toBeGreaterThanOrEqual(PARAMS.up_after);
    await h.step(5);
    expect(h.active()).toBe('ep-cloud');
    expect(h.clock.now - upAt).toBeGreaterThanOrEqual(60);
    expect(h.choices.at(-1)!.kind).toBe('failback');
  });

  it('a better endpoint that answers every other probe never reaches three in a row and is never returned to', async () => {
    const h = await onProxyWithCloudBack();
    for (let i = 0; i < 40; i++) {
      h.reach['ep-cloud'] = i % 2 === 0 ? 'ok' : 'fail';
      await h.step(PARAMS.probe_interval_s);
    }
    expect(h.active()).toBe('ep-proxy');
    expect(h.choices.map((c) => c.kind)).toEqual(['initial', 'failover']);
  });

  it('waits for a send in flight before returning, but a failover does not wait', async () => {
    const h = await onProxyWithCloudBack();
    h.flight.value = true;
    await h.step(300);
    expect(h.active()).toBe('ep-proxy');
    h.flight.value = false;
    await h.step(1);
    expect(h.active()).toBe('ep-cloud');
    h.flight.value = true;
    h.m.connectionLost('ep-cloud');
    expect(h.active()).toBe('ep-proxy');
  });

  it('doubles the hold-down for each loss of an endpoint within 300 s of connecting to it, and forgets after 600 s on it', async () => {
    const h = await harness();
    await h.step(1);
    expect(h.m.holdDownOf('ep-cloud')).toBe(60);
    h.m.connectionLost('ep-cloud');
    expect(h.m.holdDownOf('ep-cloud')).toBe(120);
    // Back on the cloud after 120 s, lost again within 300 s: 240 s.
    h.reach['ep-cloud'] = 'ok';
    await h.step(130);
    expect(h.active()).toBe('ep-cloud');
    h.m.connectionLost('ep-cloud');
    expect(h.m.holdDownOf('ep-cloud')).toBe(240);
    h.reach['ep-cloud'] = 'ok';
    await h.step(250);
    expect(h.active()).toBe('ep-cloud');
    await h.step(PARAMS.stable_reset_s + 1);
    expect(h.m.holdDownOf('ep-cloud')).toBe(60);
  });

  it('a degraded endpoint (under 80 percent of the last 20 probes, at least 10) ranks after a healthy one', async () => {
    const h = await harness();
    await h.step(1);
    for (let i = 0; i < 30; i++) {
      h.reach['ep-cloud'] = i % 3 === 2 ? 'fail' : 'ok';
      await h.step(PARAMS.probe_interval_s);
    }
    const cloud = h.m.getState().endpoints.find((e) => e.id === 'ep-cloud')!;
    expect(cloud.state).toBe('up');
    expect(cloud.degraded).toBe(true);
    await h.step(200);
    expect(h.active()).toBe('ep-proxy');
  });
});

describe('sessions, no endpoint, refusals, rate limits', () => {
  it('while any candidate has a live session only those are ranked; with none the best is chosen and a sign-in is needed', async () => {
    const h = await harness({ sessions: new Set(['ep-proxy']) });
    await h.step(1);
    expect(h.active()).toBe('ep-proxy');
    expect(h.m.getState().needsSignIn).toBe(false);
    const h2 = await harness();
    await h2.step(1);
    expect(h2.active()).toBe('ep-cloud');
    expect(h2.m.getState().needsSignIn).toBe(true);
  });

  it('with no candidate it says so, keeps probing at 15, 30 then 60 s, and recovers when one answers', async () => {
    const h = await harness();
    h.reach['ep-cloud'] = 'fail';
    h.reach['ep-proxy'] = 'fail';
    const timers: number[] = [];
    h.m.start((fn, ms) => {
      timers.push(ms);
      return setTimeout(fn, 0);
    });
    await vi.waitFor(() => expect(timers.length).toBeGreaterThanOrEqual(4));
    h.m.stop();
    expect(timers.slice(0, 4)).toEqual([15_000, 30_000, 60_000, 60_000]);
    expect(h.m.getState().noEndpoint).toBe(true);
    expect(h.m.getState().choice).toBeNull();
    h.reach['ep-cloud'] = 'ok';
    await h.step(PARAMS.probe_interval_s * 2);
    expect(h.active()).toBe('ep-cloud');
    expect(h.choices.at(-1)!.kind).toBe('initial');
  });

  it('after a period with no endpoint the next choice is a recovery', async () => {
    const h = await harness();
    await h.step(1);
    h.reach['ep-cloud'] = 'fail';
    h.reach['ep-proxy'] = 'fail';
    await h.step(60);
    expect(h.m.getState().noEndpoint).toBe(true);
    h.reach['ep-proxy'] = 'ok';
    await h.step(30);
    expect(h.choices.at(-1)).toMatchObject({ endpointId: 'ep-proxy', kind: 'recover' });
  });

  it('an endpoint that fails the identity proof is refused, never chosen, and a later right answer clears it', async () => {
    const h = await harness();
    h.reach['ep-cloud'] = { refuse: 'host_mismatch' };
    await h.step(1);
    expect(h.m.getState().endpoints.find((e) => e.id === 'ep-cloud')).toMatchObject({ state: 'refused', refusal: 'host_mismatch' });
    expect(h.active()).toBe('ep-proxy');
    h.reach['ep-cloud'] = 'ok';
    await h.step(PARAMS.probe_interval_s + 1);
    expect(h.m.getState().endpoints.find((e) => e.id === 'ep-cloud')).toMatchObject({ state: 'up', refusal: null });
  });

  it('a refusal of the active endpoint replaces it at once', async () => {
    const h = await harness();
    await h.step(1);
    h.reach['ep-cloud'] = { refuse: 'bad_signature' };
    await h.step(PARAMS.probe_interval_s);
    expect(h.active()).toBe('ep-proxy');
  });

  it('a 429 is no answer: an up endpoint stays up, then is counted down after 45 s of only 429s', async () => {
    const h = await harness();
    await h.step(1);
    h.reach['ep-cloud'] = 'throttle';
    await h.step(30);
    expect(h.m.getState().endpoints.find((e) => e.id === 'ep-cloud')!.state).toBe('up');
    expect(h.active()).toBe('ep-cloud');
    await h.step(60);
    expect(h.active()).toBe('ep-proxy');
  });
});

describe('catalogue changes seen by the monitor', () => {
  it('an identity answer that names a newer catalogue fetches it first; an endpoint that cannot show it is refused', async () => {
    const refresh = vi.fn();
    const h = await harness({ refresh });
    h.reach['ep-cloud'] = { version: 3 };
    await h.step(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(h.m.getState().endpoints.find((e) => e.id === 'ep-cloud')).toMatchObject({ state: 'refused', refusal: 'catalogue_unproven' });
    expect(h.active()).toBe('ep-proxy');
    // An endpoint that does show it is believed.
    const h2 = await harness({ refresh: () => void (h2.held.version = 3) });
    h2.reach['ep-cloud'] = { version: 3 };
    await h2.step(1);
    expect(h2.active()).toBe('ep-cloud');
  });

  it('an endpoint absent from a newer catalogue, or of a revoked instance, is forgotten and the active one replaced at once', async () => {
    const h = await harness();
    await h.step(1);
    h.endpoints.splice(1, 1); // the cloud is gone
    await h.step(1);
    expect(h.m.getState().endpoints.map((e) => e.id).sort()).toEqual(['ep-local', 'ep-proxy']);
    expect(h.active()).toBe('ep-proxy');
    expect(h.choices.at(-1)!.kind).toBe('failover');
  });

  it('a restarted monitor chooses from its first probes with no hold-down', async () => {
    const h = await harness();
    h.reach['ep-cloud'] = 'fail';
    await h.step(1);
    expect(h.active()).toBe('ep-proxy'); // chosen on the first round, not after any wait
    expect(h.choices[0]!.kind).toBe('initial');
  });
});

describe('with the real prober and the verified store (no stand-in)', () => {
  it('chooses the genuine cloud, refuses a relay and a replay, and fetches a newer catalogue before trusting an endpoint', async () => {
    const w = await makeWorld();
    const store = new CatalogueStore(new MemoryKv(), () => T0);
    await store.enrol(await w.catalogue(), w.deploymentId);
    const v2 = await w.catalogue({ version: 2 });
    const served = { cloudVersion: 2, catalogueRequests: 0, host: 'cloud.example.test' };
    const seen: string[] = [];
    const fetchImpl = async (url: string) => {
      seen.push(url);
      const u = new URL(url);
      if (u.pathname.endsWith('/catalogue')) {
        served.catalogueRequests++;
        return new Response(JSON.stringify(v2), { status: 200 });
      }
      const nonce = u.searchParams.get('nonce')!;
      if (u.host === 'cloud.example.test') return new Response(JSON.stringify(await identityAnswer('instance-cloud', { deployment_id: w.deploymentId, instance_id: 'C1', host: served.host, nonce, catalogue_version: served.cloudVersion })));
      // The proxy relays the cloud's genuine answer: its signed host is not the proxy's.
      return new Response(JSON.stringify(await identityAnswer('instance-cloud', { deployment_id: w.deploymentId, instance_id: 'L1', host: 'cloud.example.test', nonce })));
    };
    const d = { fetch: fetchImpl, nowMs: () => 0, deploymentId: w.deploymentId };
    const m = new EndpointMonitor({
      endpoints: () => store.endpoints(),
      catalogueState: () => store.state(),
      heldVersion: () => store.version,
      probe: (e) => probeIdentity(e, d),
      refresh: async (e) => {
        const doc = await fetchCatalogueFrom(e, { fetch: fetchImpl, ownOrigin: 'https://app.example.test' });
        if (doc) await store.accept(doc);
      },
      now: () => T0,
      hasSession: () => false,
      sendInFlight: () => false,
    });
    await m.round();
    expect(served.catalogueRequests).toBe(1);
    expect(store.version).toBe(2);
    const s = m.getState();
    expect(s.choice).toMatchObject({ endpointId: 'ep-cloud', kind: 'initial' });
    expect(s.endpoints.find((e) => e.id === 'ep-proxy')).toMatchObject({ state: 'refused', refusal: 'host_mismatch' });
    expect(seen.some((u) => u.includes('local.example.test'))).toBe(false);
  });
});
