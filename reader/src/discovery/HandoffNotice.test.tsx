import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { DiscoveryContext, type DiscoveryValue } from './DiscoveryContext';
import { HandoffNotice } from './HandoffNotice';
import { DiscoveryRuntime } from './runtime';
import { enrolEndpoints } from './enrol';
import { makeWorld, MemoryKv, T0 } from './testkit.test-util';

afterEach(cleanup);

async function mount(own = 'https://cloud.example.test') {
  const w = await makeWorld();
  const kv = new MemoryKv();
  await enrolEndpoints({ kv, nowS: () => T0, doc: await w.catalogue(), invitedDeployment: w.deploymentId, ownOrigin: '', prime: () => [] });
  const rt = (await DiscoveryRuntime.create({
    kv,
    nowS: () => T0,
    nowMs: () => 0,
    ownOrigin: own,
    fetch: async () => new Response('', { status: 500 }),
    hasSession: () => true,
    transport: { listen: () => () => undefined, setTimeout: () => null, clearTimeout: () => undefined, open: () => null },
  }))!;
  const value: DiscoveryValue = { status: 'active', cursor: null, binding: null, ledger: rt.ledger, registerDraftSource: () => () => undefined, runtime: rt, enrol: async () => ({ result: { ok: false, reason: 'malformed' }, primed: [] }) };
  render(
    <DiscoveryContext.Provider value={value}>
      <HandoffNotice />
    </DiscoveryContext.Provider>,
  );
  return rt;
}

describe('the notice of a move', () => {
  it('shows nothing while there is nothing to say, and nothing without a runtime', async () => {
    cleanup();
    render(<HandoffNotice />);
    expect(screen.queryByRole('status')).toBeNull();
    await mount();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('says that the Reader is moving, to which host, and that an uncertain send is not sent again', async () => {
    const rt = await mount();
    rt.setDraftSource(() => []);
    // A choice at another origin, as the monitor reports it; the window is blocked, so the notice asks for a tap.
    (rt as unknown as { onChoice(c: unknown): void }).onChoice({ endpointId: 'ep-proxy', instanceId: 'L1', origin: 'https://proxy.example.test', kind: 'failover', since: 1, from: null });
    await act(async () => undefined);
    const note = await screen.findByRole('status');
    expect(note.textContent).toContain('proxy.example.test');
    expect(note.textContent).toMatch(/sign in there/i);
    expect(screen.getByRole('button', { name: /open proxy\.example\.test/i })).toBeTruthy();
  });

  it('shows what arrived: the drafts, and the sends that have no outcome yet and were not sent again', async () => {
    const rt = await mount('https://proxy.example.test');
    await act(async () => {
      await (rt as unknown as { onHandoff(h: unknown): Promise<void> }).onHandoff({
        contract: 'c',
        deployment_id: 'd',
        from: 'ep-cloud',
        to: 'ep-proxy',
        drafts: [{ id: 'd1', text: 'words to keep' }],
        attempts: { a1: { state: 'ambiguous', instance: 'C1' } },
      });
    });
    const note = await screen.findByRole('status');
    expect(note.textContent).toContain('cloud.example.test');
    expect(note.textContent).toContain('1 draft came with you');
    expect(note.textContent).toMatch(/1 send has no outcome yet; nothing was sent again here/);
    expect(note.textContent).toContain('words to keep');
  });
});
