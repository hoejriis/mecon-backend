import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { LedgerEntry } from './attempts';
import { buildHandoff, checkHandoff, HANDOFF_ATTEMPT_FIELDS, HANDOFF_ATTEMPT_STATES, HANDOFF_CONTRACT, HANDOFF_DRAFT_FIELDS, HANDOFF_FIELDS, type Handoff, type ReceiveContext } from './handoff';
import { makeWorld } from './testkit.test-util';

const schema = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../contracts/endpoint-discovery/v1/schemas/handoff.schema.json'), 'utf8'));

const CLOUD = 'https://cloud.example.test';
const PROXY = 'https://proxy.example.test'; // the receiver's own origin in these cases: never a sender to itself

async function ctxAt(own: string): Promise<{ ctx: ReceiveContext; w: Awaited<ReturnType<typeof makeWorld>> }> {
  const w = await makeWorld();
  return { w, ctx: { deploymentId: w.deploymentId, ownEndpointId: own, endpoints: w.endpoints } };
}

const entry = (attemptId: string, phase: LedgerEntry['phase'], instanceId = 'C1'): LedgerEntry => ({ attemptId, draftId: 'd1', instanceId, phase, replaces: null });

async function valid(): Promise<{ h: Handoff; ctx: ReceiveContext }> {
  const { ctx, w } = await ctxAt('ep-proxy');
  const h = buildHandoff({
    deploymentId: w.deploymentId,
    from: 'ep-cloud',
    to: 'ep-proxy',
    drafts: [{ id: 'd1', text: 'hello' }],
    ledger: [entry('a1', 'ambiguous'), entry('a2', 'posting')],
  });
  return { h, ctx };
}

describe('the handoff payload (schemas/handoff.schema.json)', () => {
  it('has exactly the fields, states and required members of the schema', () => {
    expect([...HANDOFF_FIELDS].sort()).toEqual(Object.keys(schema.properties).sort());
    expect([...HANDOFF_FIELDS].sort()).toEqual([...schema.required].sort());
    expect([...HANDOFF_DRAFT_FIELDS].sort()).toEqual(Object.keys(schema.properties.drafts.items.properties).sort());
    const att = schema.properties.attempts.additionalProperties;
    expect([...HANDOFF_ATTEMPT_FIELDS].sort()).toEqual(Object.keys(att.properties).sort());
    expect([...HANDOFF_ATTEMPT_STATES]).toEqual(att.properties.state.enum);
    expect(schema.additionalProperties).toBe(false);
    expect(new RegExp(schema.properties.contract.pattern).test(HANDOFF_CONTRACT)).toBe(true);
  });

  it('carries the Deployment id, both endpoints, the drafts and the attempts with state and instance', async () => {
    const { h, ctx } = await valid();
    expect(h).toEqual({
      contract: HANDOFF_CONTRACT,
      deployment_id: ctx.deploymentId,
      from: 'ep-cloud',
      to: 'ep-proxy',
      drafts: [{ id: 'd1', text: 'hello' }],
      attempts: { a1: { state: 'ambiguous', instance: 'C1' }, a2: { state: 'posting', instance: 'C1' } },
    });
  });

  it('carries no credential, session id or cursor even when the source objects hold them', async () => {
    const { ctx } = await ctxAt('ep-proxy');
    // Extra members on the inputs (a session, a cursor, a token) are not copied: the payload is built from named fields.
    const drafts = [{ id: 'd1', text: 'hello', session: 'SESSION-SECRET', cursor: 'CURSOR-SECRET' }] as unknown as { id: string; text: string }[];
    const ledger = [{ ...entry('a1', 'ambiguous'), cookie: 'COOKIE-SECRET', csrf: 'CSRF-SECRET' }] as unknown as LedgerEntry[];
    const h = buildHandoff({ deploymentId: ctx.deploymentId, from: 'ep-cloud', to: 'ep-proxy', drafts, ledger });
    const text = JSON.stringify(h);
    for (const s of ['SESSION-SECRET', 'CURSOR-SECRET', 'COOKIE-SECRET', 'CSRF-SECRET']) expect(text).not.toContain(s);
    expect(Object.keys(h).sort()).toEqual([...HANDOFF_FIELDS].sort());
  });
});

describe('the receiver checks (both ways)', () => {
  it('accepts a payload from a cloud or proxy origin of its own verified catalogue', async () => {
    const { h, ctx } = await valid();
    const r = checkHandoff(h, ctx, CLOUD);
    expect(r.ok).toBe(true);
  });

  it('a posting attempt arrives ambiguous', async () => {
    const { h, ctx } = await valid();
    const r = checkHandoff(h, ctx, CLOUD);
    expect(r.ok && r.handoff.attempts['a2']).toEqual({ state: 'ambiguous', instance: 'C1' });
    expect(r.ok && r.handoff.attempts['a1']).toEqual({ state: 'ambiguous', instance: 'C1' });
  });

  it('a waiting attempt stays waiting and keeps its instance', async () => {
    const { h, ctx } = await valid();
    const r = checkHandoff({ ...h, attempts: { w1: { state: 'waiting', instance: 'C1' } } }, ctx, CLOUD);
    expect(r.ok && r.handoff.attempts['w1']).toEqual({ state: 'waiting', instance: 'C1' });
  });

  it('refuses a message from an origin that is not a cloud or proxy origin of its catalogue (the origin check, the other way)', async () => {
    const { h, ctx } = await valid();
    for (const origin of ['https://evil.example.test', 'https://local.example.test', 'http://cloud.example.test', 'https://cloud.example.test:8443', PROXY, 'null', '']) {
      expect(checkHandoff(h, ctx, origin), origin).toEqual({ ok: false, reason: 'unknown_origin' });
    }
  });

  it('refuses a pinned-key endpoint as the sender, whatever its kind', async () => {
    const { h, ctx } = await valid();
    const endpoints = ctx.endpoints.map((e) => (e.id === 'ep-cloud' ? { ...e, tls: { mode: 'pinned_spki' as const, pins: ['p'] } } : e));
    expect(checkHandoff(h, { ...ctx, endpoints }, CLOUD)).toEqual({ ok: false, reason: 'unknown_origin' });
  });

  it('refuses the origin left when it is not the one the catalogue lists for the endpoint it names', async () => {
    const { h, ctx } = await valid();
    // Sent from the cloud origin but claiming to leave the proxy endpoint.
    expect(checkHandoff({ ...h, from: 'ep-proxy' }, ctx, CLOUD)).toEqual({ ok: false, reason: 'wrong_origin' });
    expect(checkHandoff({ ...h, from: 'ep-nowhere' }, ctx, CLOUD)).toEqual({ ok: false, reason: 'unknown_origin' });
    // The local endpoint of the catalogue is listed but is not a web origin: never a sender.
    expect(checkHandoff({ ...h, from: 'ep-local' }, ctx, 'https://local.example.test')).toEqual({ ok: false, reason: 'unknown_origin' });
  });

  it('refuses another Deployment', async () => {
    const { h, ctx } = await valid();
    const other = `dep_${'0'.repeat(32)}`;
    expect(checkHandoff({ ...h, deployment_id: other }, ctx, CLOUD)).toEqual({ ok: false, reason: 'deployment_mismatch' });
    expect(checkHandoff({ ...h, deployment_id: 'dep_zz' }, ctx, CLOUD)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses a payload addressed to another endpoint than its own', async () => {
    const { h, ctx } = await valid();
    expect(checkHandoff({ ...h, to: 'ep-cloud' }, ctx, CLOUD)).toEqual({ ok: false, reason: 'wrong_target' });
  });

  it('refuses any member the schema does not name (a cursor, a session id, a credential)', async () => {
    const { h, ctx } = await valid();
    for (const extra of [{ cursor: 'c' }, { session: 's' }, { token: 't' }, { csrf: 'x' }]) {
      expect(checkHandoff({ ...h, ...extra }, ctx, CLOUD), JSON.stringify(extra)).toEqual({ ok: false, reason: 'malformed' });
    }
    expect(checkHandoff({ ...h, drafts: [{ id: 'd1', text: 'x', cursor: 'c' }] }, ctx, CLOUD)).toEqual({ ok: false, reason: 'malformed' });
    expect(checkHandoff({ ...h, attempts: { a1: { state: 'ambiguous', instance: 'C1', cookie: 'c' } } }, ctx, CLOUD)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses a payload that does not fit the schema', async () => {
    const { h, ctx } = await valid();
    const bad: unknown[] = [
      null,
      'x',
      [],
      { ...h, contract: 'other/1.0.0' },
      { ...h, from: 3 },
      { ...h, drafts: 'x' },
      { ...h, drafts: [{ id: '', text: 'x' }] },
      { ...h, drafts: [{ id: 'd', text: 4 }] },
      { ...h, attempts: [] },
      { ...h, attempts: { a: { state: 'sent', instance: 'C1' } } },
      { ...h, attempts: { a: { state: 'ambiguous', instance: '' } } },
      { ...h, attempts: { a: { state: 'ambiguous' } } },
      { ...h, drafts: Array.from({ length: 501 }, (_, i) => ({ id: `d${i}`, text: 'x' })) },
    ];
    for (const b of bad) expect(checkHandoff(b, ctx, CLOUD), JSON.stringify(b)?.slice(0, 60)).toEqual({ ok: false, reason: 'malformed' });
    const missing: Partial<Handoff> = { ...h };
    delete missing.attempts;
    expect(checkHandoff(missing, ctx, CLOUD)).toEqual({ ok: false, reason: 'malformed' });
    const proto = JSON.parse('{"__proto__": {"state": "ambiguous", "instance": "C1"}}');
    expect(checkHandoff({ ...h, attempts: proto }, ctx, CLOUD)).toEqual({ ok: false, reason: 'malformed' });
  });
});
