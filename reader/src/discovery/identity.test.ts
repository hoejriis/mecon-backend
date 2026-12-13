import { describe, expect, it, vi } from 'vitest';
import { fetchCatalogueFrom, probeIdentity, verifyIdentity, webMayUse, type ProbeDeps } from './identity';
import { identityAnswer, makeWorld, wireVectors } from './testkit.test-util';

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });

async function rig() {
  const w = await makeWorld();
  const cloud = w.endpoints[1]!;
  const nonces: string[] = [];
  const answerFor = async (url: string, over: Record<string, unknown> = {}, label = 'instance-cloud') => {
    const nonce = new URL(url).searchParams.get('nonce')!;
    nonces.push(nonce);
    return identityAnswer(label, { deployment_id: w.deploymentId, instance_id: 'C1', host: 'cloud.example.test', nonce, ...over });
  };
  const mk = (handler: (url: string, init: RequestInit) => Promise<Response>, extra: Partial<ProbeDeps> = {}): ProbeDeps => ({
    fetch: vi.fn(handler),
    nowMs: () => 0,
    deploymentId: w.deploymentId,
    ...extra,
  });
  return { w, cloud, nonces, answerFor, mk };
}

describe('identity probe', () => {
  it('w-05: the vector answer verifies for its endpoint, host and nonce, and for no other', async () => {
    const v = wireVectors().find((x) => x.id === 'w-05')!;
    const d = v.document;
    const ep = { id: 'ep-cloud', kind: 'cloud' as const, instance_id: d.instance_id, instance_key: v.public_key, origin: `https://${d.host}`, tls: { mode: 'public_ca' as const } };
    expect((await verifyIdentity(ep, d, d.nonce, d.deployment_id)).ok).toBe(true);
    expect(await verifyIdentity(ep, d, 'another-nonce-1', d.deployment_id)).toEqual({ ok: false, reason: 'nonce_mismatch' });
    expect(await verifyIdentity({ ...ep, origin: 'https://relay.example.test' }, d, d.nonce, d.deployment_id)).toEqual({ ok: false, reason: 'host_mismatch' });
    expect(await verifyIdentity({ ...ep, instance_id: 'C2' }, d, d.nonce, d.deployment_id)).toEqual({ ok: false, reason: 'instance_mismatch' });
    expect(await verifyIdentity(ep, d, d.nonce, 'dep_' + '0'.repeat(32))).toEqual({ ok: false, reason: 'deployment_mismatch' });
    expect(await verifyIdentity(ep, { ...d, authz_age_s: 5 }, d.nonce, d.deployment_id)).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('asks with a fresh random nonce, no credentials, and proves a genuine answer', async () => {
    const r = await rig();
    const deps = r.mk(async (url) => json(await r.answerFor(url)));
    const out = await probeIdentity(r.cloud, deps);
    expect(out.kind).toBe('ok');
    const [url, init] = (deps.fetch as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(url).toMatch(/^https:\/\/cloud\.example\.test\/\.well-known\/mecon\/endpoints\/v1\/identity\?nonce=[A-Za-z0-9_-]{8,64}$/);
    expect(init).toMatchObject({ credentials: 'omit', method: 'GET' });
  });

  it('uses a different nonce on every probe, never one twice', async () => {
    const r = await rig();
    const deps = r.mk(async (url) => json(await r.answerFor(url)));
    for (let i = 0; i < 50; i++) await probeIdentity(r.cloud, deps);
    expect(new Set(r.nonces).size).toBe(50);
  });

  it('refuses an answer to an earlier nonce (a replay)', async () => {
    const r = await rig();
    const replayed = await identityAnswer('instance-cloud', { deployment_id: r.w.deploymentId, instance_id: 'C1', host: 'cloud.example.test', nonce: 'an-earlier-nonce-0001' });
    const out = await probeIdentity(r.cloud, r.mk(async () => json(replayed)));
    expect(out).toEqual({ kind: 'refused', reason: 'nonce_mismatch' });
  });

  it.each([
    ['another Deployment', { deployment_id: 'dep_' + 'a'.repeat(32) }, 'instance-cloud', 'deployment_mismatch'],
    ['another instance', { instance_id: 'C9' }, 'instance-cloud', 'instance_mismatch'],
    ['another host (a relayed answer)', { host: 'proxy.example.test' }, 'instance-cloud', 'host_mismatch'],
    ['a key the catalogue does not list', {}, 'instance-local', 'bad_signature'],
  ])('refuses %s', async (_n, over, label, reason) => {
    const r = await rig();
    const out = await probeIdentity(r.cloud, r.mk(async (url) => json(await r.answerFor(url, over, label))));
    expect(out).toEqual({ kind: 'refused', reason });
  });

  it('refuses a forged signature on an otherwise right answer', async () => {
    const r = await rig();
    const out = await probeIdentity(r.cloud, r.mk(async (url) => json({ ...(await r.answerFor(url)), authz_age_s: 99 })));
    expect(out).toEqual({ kind: 'refused', reason: 'bad_signature' });
  });

  it('times out a probe that never answers; an error or a non-200 is a failed probe, a 429 is no answer', async () => {
    const r = await rig();
    const hang = r.mk(() => new Promise<Response>(() => {}), { timeoutMs: 20 });
    expect(await probeIdentity(r.cloud, hang)).toEqual({ kind: 'fail' });
    expect(await probeIdentity(r.cloud, r.mk(async () => { throw new TypeError('network'); }))).toEqual({ kind: 'fail' });
    expect(await probeIdentity(r.cloud, r.mk(async () => json({}, 503)))).toEqual({ kind: 'fail' });
    expect(await probeIdentity(r.cloud, r.mk(async () => json({}, 429, { 'Retry-After': '30' })))).toEqual({ kind: 'throttled', retryAfterS: 30 });
    expect(await probeIdentity(r.cloud, r.mk(async () => json({}, 429)))).toEqual({ kind: 'throttled', retryAfterS: 10 });
    expect((await probeIdentity(r.cloud, r.mk(async () => json('not an answer')))).kind).toBe('refused');
  });

  it('never probes or fetches from a local endpoint, nor one that needs a pinned key, whatever its state', async () => {
    const r = await rig();
    const local = r.w.endpoints[0]!;
    const pinned = { ...r.cloud, id: 'ep-pin', tls: { mode: 'pinned_spki' as const, pins: ['J_bl_7N4oiJzyWf3o0nar2yvI72MKs_C8wt1TB_uPRk'] } };
    const lan = { ...local, origin: 'https://192.168.1.20:8443' };
    const deps = r.mk(async () => json({}));
    for (const e of [local, pinned, lan]) {
      expect(webMayUse(e)).toBe(false);
      expect(await probeIdentity(e, deps)).toEqual({ kind: 'unsupported' });
      expect(await fetchCatalogueFrom(e, { fetch: deps.fetch, ownOrigin: 'https://cloud.example.test' })).toBeNull();
    }
    expect(deps.fetch).not.toHaveBeenCalled();
    expect(webMayUse(r.cloud)).toBe(true);
    expect(webMayUse(r.w.endpoints[2]!)).toBe(true);
  });

  it('sends the session cookie only to the Reader\'s own origin when it fetches a catalogue', async () => {
    const r = await rig();
    const deps = r.mk(async () => json({ a: 1 }));
    await fetchCatalogueFrom(r.cloud, { fetch: deps.fetch, ownOrigin: 'https://proxy.example.test' });
    await fetchCatalogueFrom(r.cloud, { fetch: deps.fetch, ownOrigin: 'https://cloud.example.test' });
    const inits = (deps.fetch as ReturnType<typeof vi.fn>).mock.calls.map((c) => (c[1] as RequestInit).credentials);
    expect(inits).toEqual(['omit', 'same-origin']);
    const urls = (deps.fetch as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);
    expect(urls.every((u) => u === 'https://cloud.example.test/.well-known/mecon/endpoints/v1/catalogue')).toBe(true);
  });
});
