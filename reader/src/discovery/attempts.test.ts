import { AmbiguousSendError, type ApiClient } from '../api/client';
import type { SendAttempt, SendRequest } from '../api/types';
import { postAttempt } from '../messaging/sendFlow';
import { AttemptLedger } from './attempts';
import { MemoryKv } from './testkit.test-util';

const request = { client_attempt_id: 'att-1' } as unknown as SendRequest;
const accepted = { id: 'srv-1' } as unknown as SendAttempt;
const api = (impl: () => Promise<{ attempt: SendAttempt }>) => ({ createSendAttempt: vi.fn(impl) }) as unknown as Pick<ApiClient, 'createSendAttempt'> & { createSendAttempt: ReturnType<typeof vi.fn> };

describe('an attempt is bound to its instance', () => {
  it('binds on the first post and refuses to bind to another instance, however long it stays ambiguous', async () => {
    const ledger = new AttemptLedger(new MemoryKv());
    expect((await ledger.bind('att-1', 'draft-1', 'L1')).ok).toBe(true);
    expect(await ledger.bind('att-1', 'draft-1', 'C1')).toEqual({ ok: false, boundTo: 'L1' });
    expect(ledger.mayPostTo('att-1', 'L1')).toBe(true);
    expect(ledger.mayPostTo('att-1', 'C1')).toBe(false);
    expect(ledger.mayPostTo('never-bound', 'L1')).toBe(false);
    expect(ledger.get('att-1')).toMatchObject({ attemptId: 'att-1', draftId: 'draft-1', instanceId: 'L1' });
  });

  it('a lost active endpoint makes the attempts in flight on its instance ambiguous, and only those', async () => {
    const ledger = new AttemptLedger(new MemoryKv());
    await ledger.bind('a', 'd1', 'L1');
    await ledger.bind('b', 'd2', 'C1');
    expect(ledger.sendInFlight()).toBe(true);
    await ledger.markLost('L1');
    expect(ledger.get('a')!.phase).toBe('ambiguous');
    expect(ledger.get('b')!.phase).toBe('posting');
    await ledger.settle('b', 'accepted');
    expect(ledger.sendInFlight()).toBe(false);
  });

  it('a check is allowed only to an endpoint of the instance it is bound to; a new attempt is a new id naming the old', async () => {
    const ledger = new AttemptLedger(new MemoryKv());
    await ledger.bind('a', 'd1', 'L1');
    await ledger.markLost('L1');
    expect(ledger.recheckTarget('a', 'L1')).toBe(true); // the local and the proxy endpoint of one Local Backend share it
    expect(ledger.recheckTarget('a', 'C1')).toBe(false);
    const n = await ledger.newAttempt('d1', 'a2', 'a', 'C1');
    expect(n.ok && n.entry).toMatchObject({ attemptId: 'a2', draftId: 'd1', replaces: 'a', instanceId: 'C1' });
    expect(ledger.get('a')).toMatchObject({ instanceId: 'L1', phase: 'ambiguous' }); // the old one stays as it was
    expect((await ledger.newAttempt('d1', 'a3', 'unknown', 'C1')).ok).toBe(false);
  });

  it('survives a restart with the attempt id, draft id and instance unchanged', async () => {
    const kv = new MemoryKv();
    const a = new AttemptLedger(kv);
    await a.bind('a', 'd1', 'L1');
    await a.markLost('L1');
    const b = new AttemptLedger(kv);
    await b.load();
    expect(b.get('a')).toEqual({ attemptId: 'a', draftId: 'd1', instanceId: 'L1', phase: 'ambiguous', replaces: null });
  });
});

describe('postAttempt with a binding never posts to another instance', () => {
  const sleep = async () => {};

  it('stays on the same instance: reposts the same request twice, then stays ambiguous', async () => {
    const a = api(async () => { throw new AmbiguousSendError(new Error('lost')); });
    const out = await postAttempt(a, request, { retryDelaysMs: [2000, 4000], sleep, binding: { instanceId: 'L1', current: () => 'L1' } });
    expect(out).toEqual({ phase: 'ambiguous' });
    expect(a.createSendAttempt).toHaveBeenCalledTimes(3);
    expect(a.createSendAttempt.mock.calls.every((c) => c[0] === request)).toBe(true);
  });

  it('after a switch to another instance the uncertain send is not posted again, to anyone', async () => {
    let current = 'L1';
    const a = api(async () => { throw new AmbiguousSendError(new Error('lost')); });
    const out = await postAttempt(a, request, {
      retryDelaysMs: [2000, 4000],
      sleep: async () => { current = 'C1'; }, // the switch happens while it waits
      binding: { instanceId: 'L1', current: () => current },
    });
    expect(out).toEqual({ phase: 'ambiguous' });
    expect(a.createSendAttempt).toHaveBeenCalledTimes(1);
  });

  it('an attempt bound to one instance is not even first posted while another is in use', async () => {
    const a = api(async () => ({ attempt: accepted }));
    expect(await postAttempt(a, request, { binding: { instanceId: 'L1', current: () => 'C1' } })).toEqual({ phase: 'ambiguous' });
    expect(await postAttempt(a, request, { binding: { instanceId: 'L1', current: () => null } })).toEqual({ phase: 'ambiguous' });
    expect(a.createSendAttempt).not.toHaveBeenCalled();
    expect((await postAttempt(a, request, { binding: { instanceId: 'L1', current: () => 'L1' } })).phase).toBe('accepted');
  });
});

describe('an attempt that arrived in a handoff', () => {
  it('keeps the instance it was first posted to and is never rebound by a later handoff', async () => {
    const kv = new MemoryKv();
    const ledger = new AttemptLedger(kv);
    await ledger.adopt('x', 'C1', 'ambiguous');
    await ledger.adopt('x', 'L1', 'accepted');
    expect(ledger.get('x')).toMatchObject({ instanceId: 'C1', phase: 'ambiguous' });
    expect(ledger.mayPostTo('x', 'L1')).toBe(false);
    expect(await ledger.bind('x', 'd', 'L1')).toEqual({ ok: false, boundTo: 'C1' });
    // It survives a restart as it was.
    const again = new AttemptLedger(kv);
    await again.load();
    expect(again.get('x')).toMatchObject({ instanceId: 'C1', phase: 'ambiguous' });
  });

  it('arrives ambiguous when it was posting, and is not counted as a send in flight', async () => {
    const ledger = new AttemptLedger(new MemoryKv());
    await ledger.adopt('p', 'C1', 'posting');
    await ledger.adopt('w', 'C1', 'waiting');
    expect(ledger.get('p')!.phase).toBe('ambiguous');
    expect(ledger.get('w')!.phase).toBe('waiting');
    expect(ledger.sendInFlight()).toBe(false);
    expect(ledger.recheckTarget('p', 'L1')).toBe(false);
  });
});
