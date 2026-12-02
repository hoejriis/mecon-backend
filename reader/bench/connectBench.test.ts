import { afterEach, describe, expect, it, vi } from 'vitest';
import { MockCompanion, MockTransport } from '../src/ble/mockCompanion';
import { CMD } from '../src/ble/protocol';
import { DeviceSession } from '../src/device/session';
import { BENCH_SESSION_OPTIONS, runConnectBench, type BenchResult } from './connectBench';

const S = 'SIMULATED, not hardware verified: Bluetooth connect bench';
const sessions: DeviceSession[] = [];
afterEach(() => {
  sessions.splice(0).forEach((s) => s.dispose());
  vi.restoreAllMocks();
});

function rig(silentOn?: number[], contactsSilent = false) {
  const mock = new MockCompanion({ mecon: true });
  const rx = mock.receive.bind(mock);
  mock.receive = (f) => {
    if (silentOn?.includes(f[0]!)) return; // the device never answers this request
    if (contactsSilent && f[0] === CMD.GET_CONTACTS) return;
    rx(f);
  };
  const session = new DeviceSession(new MockTransport(mock), {
    detect: { stepTimeoutMs: 120 },
    companion: { ...BENCH_SESSION_OPTIONS.companion, responseTimeoutMs: 120, connectTimeoutMs: 150, nowSec: () => 1700000000 },
  });
  sessions.push(session);
  return { mock, session };
}

const SHAPE = ['schema', 'done', 'startedAt', 'helloCompleteMs', 'connectReturnedMs', 'connect', 'finalLink', 'finalPhase', 'contacts', 'contactsLoadingAtMs', 'contactsSettledAtMs', 'contactsFinalState', 'contactsFinalCount', 'errors', 'warns', 'commandsSent', 'detectedSummary', 'detectedEvidence'];

describe(S, () => {
  it('a connected run: hello complete, contacts loading then loaded with the count, JSON-clean', async () => {
    const { session, mock } = rig();
    const updates: BenchResult[] = [];
    const r = await runConnectBench(session, { onUpdate: (u) => updates.push(u), clock: () => new Date('2026-12-02T10:00:00.000Z') });
    expect(Object.keys(r).sort()).toEqual([...SHAPE].sort());
    expect(JSON.parse(JSON.stringify(r))).toEqual(r);
    expect(r).toMatchObject({ schema: 1, done: true, startedAt: '2026-12-02T10:00:00.000Z', connect: { ok: true, error: null }, finalLink: 'connected', finalPhase: 'ready', contactsFinalState: 'loaded', contactsFinalCount: 2, errors: [], warns: [] });
    expect(r.helloCompleteMs).toBeGreaterThanOrEqual(0);
    expect(r.contactsLoadingAtMs).not.toBeNull();
    expect(r.contactsSettledAtMs).toBeGreaterThanOrEqual(r.contactsLoadingAtMs!);
    expect(r.contacts.map((c) => c.state)).toEqual(['loading', 'loaded']);
    expect(r.contacts[1]).toMatchObject({ state: 'loaded', count: 2 });
    expect(r.helloCompleteMs!).toBeLessThanOrEqual(r.contactsLoadingAtMs!);
    expect(r.detectedSummary).toMatch(/MECON firmware/);
    expect(r.detectedEvidence.join(' ')).toMatch(/hello answered over companion-frames/);
    expect(r.detectedEvidence.every((e) => typeof e === 'string')).toBe(true);
    expect(updates.at(-1)).toEqual(r);
    expect(updates.some((u) => !u.done)).toBe(true);
    // Read requests only: detection's two, then the adapter's three. No send, no config write.
    expect(mock.writes.map((w) => w[0])).toEqual([0x7f, CMD.DEVICE_QUERY, CMD.APP_START, CMD.DEVICE_QUERY, CMD.GET_CONTACTS]);
    expect(mock.sendWrites()).toHaveLength(0);
  });

  it('a timeout run: no answer to APP_START gives response_timeout with the op named, the [reader] warn, and never a hello', async () => {
    const { session } = rig([CMD.APP_START]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const r = await runConnectBench(session, { contactsWaitMs: 50 });
    expect(Object.keys(r).sort()).toEqual([...SHAPE].sort());
    expect(r.done).toBe(true);
    expect(r.connect).toEqual({ ok: false, error: 'response_timeout' });
    expect(r.helloCompleteMs).toBeNull();
    expect(r.contacts).toEqual([]);
    expect(r.contactsFinalState).toBe('idle');
    expect(r.errors).toEqual([{ code: 'response_timeout', message: expect.stringContaining('no answer to APP_START within 120 ms'), atMs: expect.any(Number) }]);
    expect(r.warns).toHaveLength(1);
    expect(r.warns[0]!.line).toMatch(/^\[reader\] response_timeout: no answer to APP_START within 120 ms$/);
    expect(warn).toHaveBeenCalledTimes(1); // the original console still gets the line
  });

  it('a connected run whose contact list stalls: connected first, contacts end failed with no half list', async () => {
    const { session } = rig(undefined, true);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const r = await runConnectBench(session);
    expect(r.connect).toEqual({ ok: true, error: null });
    expect(r.helloCompleteMs).not.toBeNull();
    expect(r.contacts.map((c) => c.state)).toEqual(['loading', 'failed']);
    expect(r.contactsFinalCount).toBe(0);
    expect(r.finalLink).toBe('connected');
    expect(r.warns.map((w) => w.line)).toEqual(['[reader] response_timeout: no answer to GET_CONTACTS within 120 ms']);
  });

  it('message sync is off: a MESSAGES_WAITING push during the run sends nothing, and the device keeps its queue', async () => {
    expect(BENCH_SESSION_OPTIONS.companion?.messageSync).toBe(false);
    const { session, mock } = rig();
    mock.queueDirectFromAlice('waiting');
    const r = await runConnectBench(session);
    mock.queueDirectFromAlice('waiting again');
    await new Promise((res) => setTimeout(res, 40));
    expect(r.connect).toEqual({ ok: true, error: null });
    expect(r.commandsSent).not.toContain('SYNC_NEXT_MESSAGE');
    expect(mock.writes.some((w) => w[0] === CMD.SYNC_NEXT_MESSAGE)).toBe(false);
    expect(mock.writes.map((w) => w[0])).toEqual([0x7f, CMD.DEVICE_QUERY, CMD.APP_START, CMD.DEVICE_QUERY, CMD.GET_CONTACTS]);
  });

  it('restores console.warn when the run ends', async () => {
    const { session } = rig();
    const before = console.warn;
    await runConnectBench(session);
    expect(console.warn).toBe(before);
  });
});
