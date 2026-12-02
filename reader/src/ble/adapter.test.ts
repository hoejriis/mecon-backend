import { afterEach, describe, expect, it, vi } from 'vitest';
import { BleAdapter, type AttemptFacts, type BackendSendPort } from './adapter';
import { MockCompanion, MockTransport, type MockCompanionOptions } from './mockCompanion';
import { SYNTHETIC_KEYS } from './fixtures/frames';
import { BleError } from './transport';
import { CMD, RESP } from './protocol';

const S = 'SIMULATED — not Android hardware verified';

const adapters: BleAdapter[] = [];
afterEach(() => {
  for (const a of adapters.splice(0)) a.dispose();
});

function rig(opts: { mock?: MockCompanionOptions; unsupported?: boolean; responseTimeoutMs?: number; connectTimeoutMs?: number; peer?: MockCompanion } = {}) {
  const mock = opts.peer ?? new MockCompanion(opts.mock);
  const transport = new MockTransport(mock, { unsupported: opts.unsupported });
  const backend: BackendSendPort & { post: ReturnType<typeof vi.fn> } = { post: vi.fn(async () => undefined) };
  const adapter = new BleAdapter({ transport, responseTimeoutMs: opts.responseTimeoutMs ?? 60, connectTimeoutMs: opts.connectTimeoutMs ?? 60, backendPath: backend, nowSec: () => 1700000000 });
  adapters.push(adapter);
  return { mock, transport, adapter, backend };
}

async function connected(opts: Parameters<typeof rig>[0] = {}) {
  const r = rig(opts);
  const res = await r.adapter.connect();
  expect(res).toEqual({ ok: true, error: null });
  return r;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alice = SYNTHETIC_KEYS.alice;
const snap = (a: BleAdapter) => a.getSnapshot();
const attempt = (a: BleAdapter, id: string): AttemptFacts => snap(a).attempts.find((x) => x.clientAttemptId === id)!;

describe(`${S}: connection states`, () => {
  it('unsupported browser yields an explicit unsupported state and never connects', async () => {
    const { adapter, mock } = rig({ unsupported: true });
    expect(snap(adapter).bleConnection).toBe('unsupported');
    expect(await adapter.connect()).toEqual({ ok: false, error: 'unsupported' });
    expect(snap(adapter).bleConnection).toBe('unsupported');
    expect(mock.writes).toHaveLength(0);
  });

  it('connect requests the device synchronously, then hello fetches self info, device info and contacts', async () => {
    const { adapter, transport, mock } = rig();
    const spy = vi.spyOn(transport, 'requestDevice');
    const p = adapter.connect();
    expect(spy).toHaveBeenCalledTimes(1); // no await before the chooser: still inside the user gesture
    expect(snap(adapter).bleConnection).toBe('requesting');
    expect(await p).toEqual({ ok: true, error: null });
    await vi.waitFor(() => expect(snap(adapter).contactsState).toBe('loaded'));
    const s = snap(adapter);
    expect(s.bleConnection).toBe('connected');
    expect(s.helloComplete).toBe(true);
    expect(s.selfInfo?.name).toBe('Synthetic Node');
    expect(s.deviceInfo?.maxChannels).toBe(8);
    expect(s.contacts.map((c) => c.name)).toEqual(['Alice Synthetic', 'Bob Synthetic']);
    expect(mock.writes.map((w) => w[0])).toEqual([1, 22, 4]); // app start, device query, get contacts
    expect(mock.sendWrites()).toHaveLength(0);
  });

  it('user cancelling the chooser returns to idle with chooser_cancelled', async () => {
    const { adapter, mock } = rig();
    mock.faults.requestDevice = 'cancel';
    expect(await adapter.connect()).toEqual({ ok: false, error: 'chooser_cancelled' });
    expect(snap(adapter).bleConnection).toBe('idle');
    expect(snap(adapter).lastError).toBe('chooser_cancelled');
    mock.faults.requestDevice = 'ok';
    expect((await adapter.connect()).ok).toBe(true); // can simply try again
  });

  it('permission denied yields denied', async () => {
    const { adapter, mock } = rig();
    mock.faults.requestDevice = 'denied';
    expect(await adapter.connect()).toEqual({ ok: false, error: 'permission_denied' });
    expect(snap(adapter).bleConnection).toBe('denied');
  });

  it('connect timeout yields disconnected with connect_timeout and no commands written', async () => {
    const { adapter, mock } = rig();
    mock.faults.connect = 'timeout';
    expect(await adapter.connect()).toEqual({ ok: false, error: 'connect_timeout' });
    expect(snap(adapter).bleConnection).toBe('disconnected');
    expect(mock.writes).toHaveLength(0);
  });

  it('background interruption drops to disconnected; reconnect restores without a chooser', async () => {
    const { adapter, mock, transport } = await connected();
    const chooser = vi.spyOn(transport, 'requestDevice');
    mock.simulateBackground();
    expect(snap(adapter).bleConnection).toBe('disconnected');
    expect(snap(adapter).helloComplete).toBe(false);
    expect((await adapter.reconnect()).ok).toBe(true);
    expect(chooser).not.toHaveBeenCalled();
    expect(snap(adapter).bleConnection).toBe('connected');
  });

  it('a send while disconnected is never written and is marked notSent, not unknown', async () => {
    const { adapter, mock } = await connected();
    mock.simulateBackground();
    const a = await adapter.sendDirect({ clientDraftId: 'd1', clientAttemptId: 'a1', contactKey: alice, text: 'hi' });
    expect(a).toMatchObject({ notSent: true, unknown: false, deviceAccepted: false, writeIssued: false });
    expect(mock.sendWrites()).toHaveLength(0);
    await adapter.reconnect();
    expect(mock.sendWrites()).toHaveLength(0); // reconnecting does not flush it
  });
});

describe(`${S}: truthful send facts`, () => {
  it('DM with ACK: accepted and acked are separate facts; rfTransmitted is not inferred from either', async () => {
    const { adapter, mock } = await connected();
    const a = await adapter.sendDirect({ clientDraftId: 'd1', clientAttemptId: 'a1', contactKey: alice, text: 'hello dm' });
    expect(a).toMatchObject({ deviceAccepted: true, unknown: false, rfTransmitted: false, dmAck: false });
    await wait(10);
    expect(attempt(adapter, 'a1')).toMatchObject({ deviceAccepted: true, dmAck: true, rfTransmitted: false, unknown: false });
    expect(mock.sendWrites()).toHaveLength(1);
    expect(mock.rf).toEqual([{ kind: 'direct', target: 'a1'.repeat(6), text: 'hello dm' }]);
  });

  it('channel send: accepted, no ACK concept, rfTransmitted not inferred', async () => {
    const { adapter, mock } = await connected();
    const a = await adapter.sendChannel({ clientDraftId: 'd1', clientAttemptId: 'a1', channelIndex: 1, text: 'hello channel' });
    await wait(10);
    expect(attempt(adapter, 'a1')).toMatchObject({ kind: 'channel', deviceAccepted: true, dmAck: false, rfTransmitted: false, unknown: false });
    expect(a.deviceAccepted).toBe(true);
    expect(mock.sendWrites()).toHaveLength(1);
  });

  it('channel send also works when the firmware answers with SENT instead of OK', async () => {
    const { adapter } = await connected({ mock: { channelReply: 'sent' } });
    const a = await adapter.sendChannel({ clientDraftId: 'd', clientAttemptId: 'a', channelIndex: 0, text: 'x' });
    expect(a).toMatchObject({ deviceAccepted: true, rfTransmitted: false, dmAck: false });
  });

  it('rfTransmitted only ever comes from its own evidence call', async () => {
    const { adapter } = await connected();
    await adapter.sendDirect({ clientDraftId: 'd', clientAttemptId: 'a1', contactKey: alice, text: 'x' });
    await wait(10);
    expect(attempt(adapter, 'a1').rfTransmitted).toBe(false);
    adapter.recordRfTransmitEvidence('a1');
    expect(attempt(adapter, 'a1')).toMatchObject({ rfTransmitted: true, dmAck: true, deviceAccepted: true });
  });

  it('a device error response is a definite refusal: not accepted, not unknown, one write', async () => {
    const { adapter, mock } = await connected();
    const a = await adapter.sendDirect({ clientDraftId: 'd', clientAttemptId: 'a1', contactKey: 'ee'.repeat(32), text: 'x' });
    expect(a).toMatchObject({ deviceAccepted: false, unknown: false, deviceError: { code: 2, name: 'not_found' } });
    expect(mock.sendWrites()).toHaveLength(1);
    expect(mock.rf).toHaveLength(0);
    const c = await adapter.sendChannel({ clientDraftId: 'd', clientAttemptId: 'a2', channelIndex: 9, text: 'x' });
    expect(c).toMatchObject({ deviceAccepted: false, unknown: false, deviceError: { name: 'not_found' } });
  });

  it('ACK window passing without an ACK is ackTimedOut, not unknown and not failure', async () => {
    const { adapter, mock } = await connected({ mock: { suggestedTimeoutMs: 10 } });
    mock.faults.dropNextAck = true;
    await adapter.sendDirect({ clientDraftId: 'd', clientAttemptId: 'a1', contactKey: alice, text: 'x' });
    await wait(40);
    expect(attempt(adapter, 'a1')).toMatchObject({ deviceAccepted: true, dmAck: false, ackTimedOut: true, unknown: false });
  });

  it('rejects over-long text and reused attempt ids before writing anything', async () => {
    const { adapter, mock } = await connected();
    await expect(adapter.sendDirect({ clientDraftId: 'd', clientAttemptId: 'a0', contactKey: alice, text: 'x'.repeat(200) })).rejects.toMatchObject({ code: 'text_too_long' });
    expect(mock.sendWrites()).toHaveLength(0);
    expect(snap(adapter).attempts).toHaveLength(0);
    await adapter.sendDirect({ clientDraftId: 'd', clientAttemptId: 'a1', contactKey: alice, text: 'x' });
    await expect(adapter.sendDirect({ clientDraftId: 'd', clientAttemptId: 'a1', contactKey: alice, text: 'x' })).rejects.toMatchObject({ code: 'attempt_reused' });
    expect(mock.sendWrites()).toHaveLength(1);
  });
});

describe(`${S}: limits and retries from the public firmware's wire answers`, () => {
  it('channel text is sized against the device\'s own "<name>: " prefix and refused before any write when it would be cut', async () => {
    const { adapter, mock } = await connected();
    // self name "Synthetic Node" + ": " = 16 bytes, so 144 bytes of text fit
    await expect(adapter.sendChannel({ clientDraftId: 'd', clientAttemptId: 'c0', channelIndex: 0, text: 'x'.repeat(145) })).rejects.toMatchObject({ code: 'text_too_long' });
    expect(mock.sendWrites()).toHaveLength(0);
    await adapter.sendChannel({ clientDraftId: 'd', clientAttemptId: 'c1', channelIndex: 0, text: 'x'.repeat(144) });
    expect(mock.sendWrites()).toHaveLength(1);
  });

  it('a channel send without known self info is refused and writes nothing', async () => {
    const { adapter, mock } = rig();
    await expect(adapter.sendChannel({ clientDraftId: 'd', clientAttemptId: 'c', channelIndex: 0, text: 'x' })).rejects.toBeInstanceOf(BleError);
    expect(mock.writes).toHaveLength(0);
  });

  it('a manual retry of the same draft is a new attempt id with the next firmware attempt byte; another draft starts at 0', async () => {
    const { adapter, mock } = await connected();
    await adapter.sendDirect({ clientDraftId: 'd1', clientAttemptId: 'a1', contactKey: alice, text: 'x' });
    await adapter.sendDirect({ clientDraftId: 'd1', clientAttemptId: 'a2', contactKey: alice, text: 'x' });
    await adapter.sendDirect({ clientDraftId: 'd2', clientAttemptId: 'b1', contactKey: alice, text: 'y' });
    expect(mock.sendWrites().map((w) => w[2])).toEqual([0, 1, 0]);
  });
});

describe(`${S}: uncertain outcomes are never resent and never rerouted`, () => {
  for (const when of ['before_device', 'after_device'] as const) {
    it(`link lost mid-send (${when}) becomes unknown; one write; no resend after reconnect; no Backend call`, async () => {
      const { adapter, mock, backend } = await connected();
      mock.faults.disconnectOnSend = when;
      const a = await adapter.sendDirect({ clientDraftId: 'd1', clientAttemptId: 'a1', contactKey: alice, text: 'once' });
      expect(a).toMatchObject({ unknown: true, deviceAccepted: false, dmAck: false, rfTransmitted: false, writeIssued: true });
      expect(snap(adapter).bleConnection).toBe('disconnected');
      expect(mock.rf).toHaveLength(when === 'after_device' ? 1 : 0); // truth the app cannot see
      mock.faults.disconnectOnSend = null;
      expect((await adapter.reconnect()).ok).toBe(true);
      await wait(20);
      expect(mock.sendWrites()).toHaveLength(1);
      expect(mock.rf.length).toBe(when === 'after_device' ? 1 : 0);
      expect(attempt(adapter, 'a1').unknown).toBe(true);
      expect(backend.post).not.toHaveBeenCalled();
    });
  }

  it('notification never arrives: timeout makes it unknown, the link is reset, nothing is resent or sent to the Backend', async () => {
    const { adapter, mock, backend } = await connected();
    mock.faults.dropNextSendReply = true;
    const a = await adapter.sendDirect({ clientDraftId: 'd1', clientAttemptId: 'a1', contactKey: alice, text: 'once' });
    expect(a).toMatchObject({ unknown: true, deviceAccepted: false, reason: 'response_timeout' });
    expect(mock.rf).toHaveLength(1); // the device did transmit; the app does not know
    expect(snap(adapter).bleConnection).toBe('disconnected'); // reset, so a late reply cannot be paired with a later command
    await wait(100);
    await adapter.reconnect();
    await wait(100);
    expect(mock.sendWrites()).toHaveLength(1);
    expect(attempt(adapter, 'a1').unknown).toBe(true);
    expect(backend.post).not.toHaveBeenCalled();
  });

  it('only a new explicit attempt with a new attempt id sends again, and it is its own attempt', async () => {
    const { adapter, mock } = await connected();
    mock.faults.dropNextSendReply = true;
    await adapter.sendDirect({ clientDraftId: 'd1', clientAttemptId: 'a1', contactKey: alice, text: 'once' });
    await adapter.reconnect();
    const b = await adapter.sendDirect({ clientDraftId: 'd1', clientAttemptId: 'a2', contactKey: alice, text: 'once' });
    expect(b).toMatchObject({ deviceAccepted: true, unknown: false });
    expect(mock.sendWrites()).toHaveLength(2);
    expect(attempt(adapter, 'a1').unknown).toBe(true); // history is not merged or rewritten
    expect(attempt(adapter, 'a1').deviceAccepted).toBe(false);
  });

  it('a queued attempt behind a send that loses the link is notSent and is never written later', async () => {
    const { adapter, mock } = await connected();
    mock.faults.disconnectOnSend = 'before_device';
    const first = adapter.sendDirect({ clientDraftId: 'd1', clientAttemptId: 'a1', contactKey: alice, text: 'one' });
    const second = adapter.sendDirect({ clientDraftId: 'd2', clientAttemptId: 'a2', contactKey: alice, text: 'two' });
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1.unknown).toBe(true);
    expect(r2).toMatchObject({ notSent: true, unknown: false, writeIssued: false });
    mock.faults.disconnectOnSend = null;
    await adapter.reconnect();
    await wait(20);
    expect(mock.sendWrites()).toHaveLength(1);
  });

  it('duplicate notifications do not write twice, do not double-count, and do not poison the next send', async () => {
    const { adapter, mock } = await connected();
    mock.faults.duplicateNotifications = true;
    await adapter.sendDirect({ clientDraftId: 'd1', clientAttemptId: 'a1', contactKey: alice, text: 'one' });
    await wait(10);
    expect(mock.sendWrites()).toHaveLength(1);
    expect(attempt(adapter, 'a1')).toMatchObject({ deviceAccepted: true, dmAck: true, unknown: false });
    expect(adapter.strayFrames).toBeGreaterThan(0);
    const b = await adapter.sendDirect({ clientDraftId: 'd2', clientAttemptId: 'a2', contactKey: alice, text: 'two' });
    await wait(10);
    expect(b.deviceAccepted).toBe(true);
    expect(mock.sendWrites()).toHaveLength(2);
    expect(mock.rf.map((r) => r.text)).toEqual(['one', 'two']);
  });

  it('page reload: a fresh adapter has no attempts and never replays the lost one', async () => {
    const first = await connected();
    first.mock.faults.disconnectOnSend = 'after_device';
    await first.adapter.sendDirect({ clientDraftId: 'd1', clientAttemptId: 'a1', contactKey: alice, text: 'once' });
    first.mock.faults.disconnectOnSend = null;
    first.mock.simulateHostReload();
    first.adapter.dispose();
    const second = rig({ peer: first.mock });
    expect(snap(second.adapter).attempts).toEqual([]);
    expect(snap(second.adapter).bleConnection).toBe('idle');
    expect((await second.adapter.connect()).ok).toBe(true);
    await wait(20);
    expect(first.mock.sendWrites()).toHaveLength(1);
    expect(first.mock.rf).toHaveLength(1);
    expect(second.backend.post).not.toHaveBeenCalled();
  });
});

describe(`${S}: receive and storage`, () => {
  it('MSG_WAITING triggers a sync; DM and channel messages land in the inbox once, even with duplicate notifications', async () => {
    const { adapter, mock } = await connected();
    mock.faults.duplicateNotifications = true;
    mock.queueDirectFromAlice('hi from alice');
    mock.queueChannelMessage(1, 'hello channel');
    await wait(40);
    const inbox = snap(adapter).inbox;
    expect(inbox.map((m) => (m.kind === 'direct' ? m.message.text : m.message.text)).sort()).toEqual(['hello channel', 'hi from alice']);
    expect(inbox).toHaveLength(2);
    expect(mock.sendWrites()).toHaveLength(0);
  });

  it('message sync: the default reads the queue on a MESSAGES_WAITING push; with messageSync false nothing is sent', async () => {
    const on = await connected();
    on.mock.queueDirectFromAlice('one');
    await wait(40);
    expect(on.mock.writes.filter((w) => w[0] === CMD.SYNC_NEXT_MESSAGE).length).toBeGreaterThan(0);
    expect(snap(on.adapter).inbox).toHaveLength(1);

    const mock = new MockCompanion();
    const adapter = new BleAdapter({ transport: new MockTransport(mock), responseTimeoutMs: 60, connectTimeoutMs: 60, nowSec: () => 1700000000, messageSync: false });
    adapters.push(adapter);
    expect(await adapter.connect()).toEqual({ ok: true, error: null });
    const before = mock.writes.length;
    mock.queueDirectFromAlice('two');
    await wait(40);
    await adapter.syncMessages();
    expect(mock.writes).toHaveLength(before);
    expect(mock.writes.some((w) => w[0] === CMD.SYNC_NEXT_MESSAGE)).toBe(false);
    expect(snap(adapter).inbox).toHaveLength(0);
  });

  it('persists nothing: no localStorage, sessionStorage or IndexedDB use across a full session', async () => {
    const before = [localStorage.length, sessionStorage.length];
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const { adapter } = await connected();
    await adapter.sendDirect({ clientDraftId: 'd', clientAttemptId: 'a', contactKey: alice, text: 'x' });
    await adapter.sendChannel({ clientDraftId: 'd', clientAttemptId: 'b', channelIndex: 0, text: 'x' });
    expect(setItem).not.toHaveBeenCalled();
    expect([localStorage.length, sessionStorage.length]).toEqual(before);
    setItem.mockRestore();
  });

  it('BleError carries a code', () => {
    expect(new BleError('unsupported').code).toBe('unsupported');
  });
});

describe(`${S}: reply timer starts after the write`, () => {
  /** A transport whose write stays pending (the OS pairing prompt), then lands and replies after `replyAfterMs`. */
  class SlowWrite extends MockTransport {
    constructor(
      peer: MockCompanion,
      private writeMs: number,
      private replyAfterMs: number,
    ) {
      super(peer);
    }
    override async write(frame: Uint8Array): Promise<void> {
      if (this.writeMs === Infinity) return new Promise<void>(() => undefined);
      await new Promise((r) => setTimeout(r, this.writeMs));
      setTimeout(() => this.peer.receive(frame), this.replyAfterMs);
    }
  }
  const fakeRig = (writeMs: number, replyAfterMs: number, mock?: MockCompanionOptions) => {
    const peer = new MockCompanion(mock);
    const transport = new SlowWrite(peer, writeMs, replyAfterMs);
    // the first write is exchanged after the chooser and connect; the adapter uses the real default bounds
    const adapter = new BleAdapter({ transport, nowSec: () => 1700000000 });
    adapters.push(adapter);
    return { adapter, peer };
  };
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('a write pending 8 s (PIN typing) then a reply within 1 s connects', async () => {
    vi.useFakeTimers();
    const { adapter } = fakeRig(8000, 1000);
    const p = adapter.connect();
    await vi.advanceTimersByTimeAsync(3 * 9000 + 100);
    expect(await p).toEqual({ ok: true, error: null });
  });

  it('a write that never resolves fails write_timeout after the write bound, naming the op', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { adapter } = fakeRig(Infinity, 0);
    const p = adapter.connect();
    await vi.advanceTimersByTimeAsync(59_000);
    expect(snap(adapter).lastError).toBeNull();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await p).toEqual({ ok: false, error: 'write_timeout' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain('APP_START');
  });

  it('a reply later than 5 s after the write fails response_timeout naming the op', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { adapter } = fakeRig(8000, 6000);
    const p = adapter.connect();
    await vi.advanceTimersByTimeAsync(8000 + 4900);
    expect(snap(adapter).lastError).toBeNull();
    await vi.advanceTimersByTimeAsync(200);
    expect(await p).toEqual({ ok: false, error: 'response_timeout' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain('APP_START');
  });

  it('the error detail names the exchange', async () => {
    const { adapter } = rig({ mock: { silent: true }, responseTimeoutMs: 30 });
    const errs: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((m: string) => void errs.push(m));
    const orig = (adapter as unknown as { exchange: (op: string, ...r: unknown[]) => Promise<unknown> }).exchange.bind(adapter);
    let detail = '';
    (adapter as unknown as { exchange: unknown }).exchange = async (op: string, ...r: unknown[]) => {
      try {
        return await orig(op, ...r);
      } catch (e) {
        detail = (e as BleError).message;
        throw e;
      }
    };
    expect(await adapter.connect()).toEqual({ ok: false, error: 'response_timeout' });
    expect(detail).toBe('no answer to APP_START');
    expect(errs[0]).not.toMatch(/key|text/i);
  });
});

describe(`${S}: a slow multi-frame reply on a measured link`, () => {
  /** Delivers every notification `gapMs` after the previous one (and after `firstMs` from the write), in order, like a slow BLE notify queue. */
  class Paced extends MockTransport {
    private freeAt = 0;
    constructor(
      peer: MockCompanion,
      private gapMs: number,
    ) {
      super(peer);
    }
    override onFrame(cb: (f: Uint8Array) => void): () => void {
      return super.onFrame((f) => {
        const at = Math.max(Date.now(), this.freeAt) + this.gapMs;
        this.freeAt = at;
        setTimeout(() => cb(f), at - Date.now());
      });
    }
  }
  const contacts = Array.from({ length: 30 }, (_, i) => ({ key: i.toString(16).padStart(2, '0').repeat(32), name: `Contact ${i}` }));
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('a contacts list that takes longer than 5 s in total connects while every frame arrives within 5 s of the last', async () => {
    vi.useFakeTimers();
    const peer = new MockCompanion({ contacts });
    const adapter = new BleAdapter({ transport: new Paced(peer, 250), nowSec: () => 1700000000 });
    adapters.push(adapter);
    const p = adapter.connect();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await p).toEqual({ ok: true, error: null });
    expect(adapter.getSnapshot().contacts).toHaveLength(30);
  });

  const stallAfter = (peer: MockCompanion, frames: number) => {
    let n = 0;
    const emit = (peer as unknown as { emit: (f: Uint8Array) => void }).emit.bind(peer);
    (peer as unknown as { emit: (f: Uint8Array) => void }).emit = (f) => {
      if (peer.writes.some((w) => w[0] === 4) && ++n > frames) return;
      emit(f);
    };
  };

  it('a reply that goes silent for more than 5 s mid-list fails the contact load naming GET_CONTACTS; the connection stays up', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const peer = new MockCompanion({ contacts });
    const adapter = new BleAdapter({ transport: new Paced(peer, 250), nowSec: () => 1700000000 });
    adapters.push(adapter);
    stallAfter(peer, 6);
    const p = adapter.connect();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await p).toEqual({ ok: true, error: null });
    const sn = adapter.getSnapshot();
    expect(sn).toMatchObject({ bleConnection: 'connected', helloComplete: true, contactsState: 'failed', lastError: null });
    expect(String(warn.mock.calls[0]![0])).toContain('GET_CONTACTS');
  });

  it('500 contacts at 250 ms per frame: connected in under 2 s, contacts loaded about 125 s later, nothing fails meanwhile', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const many = Array.from({ length: 500 }, (_, i) => ({ key: i.toString(16).padStart(4, '0').repeat(16), name: `C${i}` }));
    const peer = new MockCompanion({ contacts: many });
    const adapter = new BleAdapter({ transport: new Paced(peer, 250), nowSec: () => 1700000000 });
    adapters.push(adapter);
    const p = adapter.connect();
    await vi.advanceTimersByTimeAsync(2000);
    expect(await p).toEqual({ ok: true, error: null });
    expect(adapter.getSnapshot()).toMatchObject({ bleConnection: 'connected', helloComplete: true, contactsState: 'loading' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(adapter.getSnapshot()).toMatchObject({ bleConnection: 'connected', contactsState: 'loading', contacts: [] });
    await vi.advanceTimersByTimeAsync(80_000);
    expect(adapter.getSnapshot()).toMatchObject({ bleConnection: 'connected', contactsState: 'loaded', lastError: null });
    expect(adapter.getSnapshot().contacts).toHaveLength(500);
    expect(warn).not.toHaveBeenCalled();
  });

  it('a stall after 200 of 500 contacts reads as failed with no half list, never as loaded', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const many = Array.from({ length: 500 }, (_, i) => ({ key: i.toString(16).padStart(4, '0').repeat(16), name: `C${i}` }));
    const peer = new MockCompanion({ contacts: many });
    const adapter = new BleAdapter({ transport: new Paced(peer, 250), nowSec: () => 1700000000 });
    adapters.push(adapter);
    stallAfter(peer, 201); // contacts-start plus 200 contacts
    const p = adapter.connect();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(await p).toEqual({ ok: true, error: null });
    const sn = adapter.getSnapshot();
    expect(sn.contactsState).toBe('failed');
    expect(sn.contacts).toEqual([]);
    expect(sn.bleConnection).toBe('connected');
  });

  it('a GATT connect that completes at 15 s (the user typing the pairing PIN) succeeds', async () => {
    vi.useFakeTimers();
    class SlowConnect extends MockTransport {
      override async connect(): Promise<void> {
        await new Promise((r) => setTimeout(r, 15_000));
        return super.connect();
      }
    }
    const adapter = new BleAdapter({ transport: new SlowConnect(new MockCompanion()), nowSec: () => 1700000000 });
    adapters.push(adapter);
    const p = adapter.connect();
    await vi.advanceTimersByTimeAsync(17_000);
    expect(await p).toEqual({ ok: true, error: null });
  });
});

describe(`${S}: requests go ahead while the contact list streams`, () => {
  // The device streams one contact per 250 ms and answers every other command between two of them.
  const big = [{ key: alice, name: 'Alice' }, ...Array.from({ length: 499 }, (_, i) => ({ key: (i + 1).toString(16).padStart(4, '0').repeat(16), name: `C${i}` }))];
  const start = async (extra: Partial<MockCompanionOptions> = {}) => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const peer = new MockCompanion({ contacts: big, contactFrameGapMs: 250, ...extra });
    const adapter = new BleAdapter({ transport: new MockTransport(peer), nowSec: () => 1700000000 });
    adapters.push(adapter);
    const p = adapter.connect();
    await vi.advanceTimersByTimeAsync(10);
    expect(await p).toEqual({ ok: true, error: null });
    return { peer, adapter };
  };
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('a send 2 s after connect completes within a second of fake time; the list still completes with all 500', async () => {
    const { peer, adapter } = await start();
    await vi.advanceTimersByTimeAsync(2000);
    expect(snap(adapter).contactsState).toBe('loading');
    let accepted = false;
    const sent = adapter.sendDirect({ clientDraftId: 'd', clientAttemptId: 'a1', contactKey: alice, text: 'hi' }).then((a) => (accepted = a.deviceAccepted));
    await vi.advanceTimersByTimeAsync(1000);
    expect(accepted).toBe(true);
    await sent;
    expect(snap(adapter).contactsState).toBe('loading'); // the send did not wait for the list
    expect(peer.rf).toEqual([{ kind: 'direct', target: 'a1'.repeat(6), text: 'hi' }]);
    await vi.advanceTimersByTimeAsync(130_000);
    expect(snap(adapter)).toMatchObject({ contactsState: 'loaded', bleConnection: 'connected', lastError: null });
    expect(snap(adapter).contacts).toHaveLength(500);
    expect(peer.writes.filter((w) => w[0] === 4)).toHaveLength(1); // one GET_CONTACTS, no restart
  });

  it('a message sync during the load drains the queue within a second and the list still completes', async () => {
    const { peer, adapter } = await start();
    await vi.advanceTimersByTimeAsync(2000);
    peer.queueDirectFromAlice('hello from afar'); // MSG_WAITING starts a sync
    await vi.advanceTimersByTimeAsync(1000);
    expect(snap(adapter).inbox.map((m) => m.message.text)).toEqual(['hello from afar']);
    expect(snap(adapter).contactsState).toBe('loading');
    await vi.advanceTimersByTimeAsync(130_000);
    expect(snap(adapter).contacts).toHaveLength(500);
  });

  it('repeated sends during the load never starve it: 20 sends, 5 s apart, all accepted, the list completes', async () => {
    const { peer, adapter } = await start();
    for (let i = 0; i < 20; i++) {
      await vi.advanceTimersByTimeAsync(5000);
      const a = adapter.sendDirect({ clientDraftId: `d${i}`, clientAttemptId: `a${i}`, contactKey: alice, text: `m${i}` });
      await vi.advanceTimersByTimeAsync(100);
      expect((await a).deviceAccepted).toBe(true);
    }
    expect(snap(adapter).contactsState).toBe('loading');
    await vi.advanceTimersByTimeAsync(40_000);
    expect(snap(adapter)).toMatchObject({ contactsState: 'loaded', lastError: null });
    expect(snap(adapter).contacts).toHaveLength(500);
    expect(peer.rf).toHaveLength(20);
    expect(peer.writes.filter((w) => w[0] === 4)).toHaveLength(1);
  });

  it('no frame mix-up: a refused send gets its own error, a contact frame never completes a send, the list has no gap', async () => {
    const { adapter } = await start();
    await vi.advanceTimersByTimeAsync(2000);
    const bad = adapter.sendDirect({ clientDraftId: 'x', clientAttemptId: 'bad', contactKey: 'ee'.repeat(32), text: 'x' });
    await vi.advanceTimersByTimeAsync(500);
    expect(await bad).toMatchObject({ deviceAccepted: false, unknown: false, deviceError: { name: 'not_found' } });
    const ok = adapter.sendDirect({ clientDraftId: 'y', clientAttemptId: 'ok', contactKey: alice, text: 'y' });
    await vi.advanceTimersByTimeAsync(500);
    expect(await ok).toMatchObject({ deviceAccepted: true });
    await vi.advanceTimersByTimeAsync(130_000);
    expect(snap(adapter).contactsState).toBe('loaded');
    expect(snap(adapter).contacts.map((c) => c.name)).toEqual(big.map((c) => c.name));
    expect(adapter.strayFrames).toBe(0);
  });

  it('contact frames that arrive while a send waits for a slow reply still belong to the list, and the reply still belongs to the send', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    class SlowSentReply extends MockTransport {
      override onFrame(cb: (f: Uint8Array) => void): () => void {
        return super.onFrame((f) => (f[0] === RESP.SENT ? void setTimeout(() => cb(f), 3000) : cb(f)));
      }
    }
    const peer = new MockCompanion({ contacts: big, contactFrameGapMs: 250 });
    const adapter = new BleAdapter({ transport: new SlowSentReply(peer), nowSec: () => 1700000000 });
    adapters.push(adapter);
    const p = adapter.connect();
    await vi.advanceTimersByTimeAsync(2000);
    expect(await p).toEqual({ ok: true, error: null });
    const sent = adapter.sendDirect({ clientDraftId: 'l', clientAttemptId: 'slow', contactKey: alice, text: 'z' });
    await vi.advanceTimersByTimeAsync(3500); // about 12 contact frames pass while the send is in flight
    expect(await sent).toMatchObject({ deviceAccepted: true, unknown: false });
    await vi.advanceTimersByTimeAsync(130_000);
    expect(snap(adapter)).toMatchObject({ contactsState: 'loaded', lastError: null });
    expect(snap(adapter).contacts).toHaveLength(500);
    // (the early recipient ACK, which this delayed reply lets arrive first, is the one stray frame)
    expect(adapter.strayFrames).toBeLessThanOrEqual(1);
  });

  it('contacts paused for 12 s while the device answers other requests: the load stays alive and completes', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const t0 = Date.now();
    // Holds the contact frames that would arrive between 2 s and 14 s until 14 s, in order; every other frame passes.
    class Paused extends MockTransport {
      override onFrame(cb: (f: Uint8Array) => void): () => void {
        return super.onFrame((f) => {
          const now = Date.now() - t0;
          if ((f[0] === RESP.CONTACT || f[0] === RESP.END_OF_CONTACTS) && now >= 2000 && now < 14_000) setTimeout(() => cb(f), 14_000 - now);
          else cb(f);
        });
      }
    }
    const peer = new MockCompanion({ contacts: big, contactFrameGapMs: 250 });
    const adapter = new BleAdapter({ transport: new Paused(peer), nowSec: () => 1700000000 });
    adapters.push(adapter);
    const p = adapter.connect();
    await vi.advanceTimersByTimeAsync(10);
    expect(await p).toEqual({ ok: true, error: null });
    // Slow replies arrive every 3 s while no contact frame does (silence of 12 s > the 5 s bound).
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(i === 0 ? 2500 : 3000);
      expect(await adapter.sendDirect({ clientDraftId: `p${i}`, clientAttemptId: `pa${i}`, contactKey: alice, text: 'z' })).toMatchObject({ deviceAccepted: true });
    }
    await vi.advanceTimersByTimeAsync(130_000);
    expect(snap(adapter)).toMatchObject({ contactsState: 'loaded', lastError: null });
    expect(snap(adapter).contacts).toHaveLength(500);
  });

  it('a refresh during the load joins it: no second GET_CONTACTS, no refusal', async () => {
    const { peer, adapter } = await start();
    await vi.advanceTimersByTimeAsync(2000);
    const r = adapter.refreshContacts();
    await vi.advanceTimersByTimeAsync(130_000);
    await r;
    expect(peer.writes.filter((w) => w[0] === 4)).toHaveLength(1);
    expect(snap(adapter)).toMatchObject({ contactsState: 'loaded', lastError: null });
  });

  it('a link that drops mid-load fails the load, and the next link loads again from the start', async () => {
    const { peer, adapter } = await start();
    await vi.advanceTimersByTimeAsync(20_000);
    peer.simulateBackground();
    await vi.advanceTimersByTimeAsync(10);
    expect(snap(adapter).contactsState).toBe('idle');
    expect(snap(adapter).contacts).toEqual([]);
    const p = adapter.reconnect();
    await vi.advanceTimersByTimeAsync(10);
    expect(await p).toEqual({ ok: true, error: null });
    await vi.advanceTimersByTimeAsync(130_000);
    expect(snap(adapter)).toMatchObject({ contactsState: 'loaded' });
    expect(snap(adapter).contacts).toHaveLength(500);
  });
});
